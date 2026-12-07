import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const apiOrigin = "https://api.github.com";
const apiVersion = "2026-03-10";
const pageSize = 100;
const maxPages = 10;
const sha = /^[0-9a-f]{40}$/;
const repositoryName = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;

export function validRepositoryName(name) {
  return (
    typeof name === "string" && repositoryName.test(name) && !/\/(?:\.{1,2})$|\.git$/i.test(name)
  );
}

function validBranch(name) {
  return (
    typeof name === "string" &&
    /^[a-z\d_][a-z\d_./-]{0,254}$/i.test(name) &&
    !name.includes("..") &&
    !name.endsWith(".") &&
    name.split("/").every((part) => part && !part.startsWith(".") && !part.endsWith(".lock"))
  );
}

export function readGithub(run, endpoint) {
  const result = run(
    "gh",
    [
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      "--include",
      "--header",
      "Accept: application/vnd.github+json",
      "--header",
      `X-GitHub-Api-Version: ${apiVersion}`,
      "--header",
      "Cache-Control: no-cache",
      endpoint,
    ],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        GH_DEBUG: "",
        GH_FORCE_TTY: "",
        GH_PROMPT_DISABLED: "1",
        NO_COLOR: "1",
      },
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
    },
  );
  if (result.error || result.signal || typeof result.stdout !== "string")
    return { httpStatus: null, error: "transport_unavailable" };

  const separator = /\r?\n\r?\n/.exec(result.stdout);
  const status = /^HTTP\/\d+(?:\.\d+)? ([1-5]\d{2})(?:[ \r\n]|$)/.exec(result.stdout);
  if (!separator || !status) return { httpStatus: null, error: "invalid_http_response" };
  const httpStatus = Number(status[1]);
  if (httpStatus !== 200) return { httpStatus, error: "http_status" };
  if (result.status !== 0) return { httpStatus, error: "transport_unavailable" };

  const link = result.stdout
    .slice(0, separator.index)
    .split(/\r?\n/)
    .filter((line) => /^link:/i.test(line))
    .map((line) => line.slice(5).trim())
    .join(", ");
  try {
    return {
      httpStatus,
      link,
      body: JSON.parse(result.stdout.slice(separator.index + separator[0].length)),
    };
  } catch {
    return { httpStatus, error: "invalid_json" };
  }
}

function endpointUrl(value, repository, route, allowNumericRepository = false) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  if (!url || url.origin !== apiOrigin || url.username || url.password || url.hash) return null;
  try {
    const path = decodeURIComponent(url.pathname);
    const named = /^\/repos\/([^/]+\/[^/]+)\/(.+)$/.exec(path);
    if (named?.[1].toLowerCase() === repository.toLowerCase() && named[2] === route) return url;
    // GitHub pagination links may use the repository's numeric ID.
    if (allowNumericRepository && /^\/repositories\/[1-9]\d*\/(.+)$/.exec(path)?.[1] === route)
      return url;
    return null;
  } catch {
    return null;
  }
}

function observeBranch(read, repository, branch, path) {
  const { httpStatus, error, body } = read(path);
  if (error) return { httpStatus, reason: error };
  const url = endpointUrl(body?._links?.self, repository, `branches/${branch}`);
  if (
    !url ||
    url.search ||
    body.name !== branch ||
    typeof body.commit?.sha !== "string" ||
    !sha.test(body.commit.sha) ||
    typeof body.protected !== "boolean"
  )
    return { httpStatus, reason: "unexpected_branch" };
  return { httpStatus, sha: body.commit.sha, protected: body.protected };
}

function rulePageLinks(link, repository, branch) {
  const pages = new Map();
  if (!link) return pages;
  for (const entry of link.split(/,\s*(?=<)/)) {
    const parts = /^<([^<>]+)>\s*;\s*rel="(first|prev|next|last)"$/.exec(entry);
    if (!parts || pages.has(parts[2])) return null;
    const url = endpointUrl(parts[1], repository, `rules/branches/${branch}`, true);
    if (!url) return null;
    const values = url.searchParams.getAll("page");
    const sizes = url.searchParams.getAll("per_page");
    if (
      values.length !== 1 ||
      !/^[1-9]\d*$/.test(values[0]) ||
      sizes.length > 1 ||
      sizes.some((size) => size !== String(pageSize)) ||
      [...url.searchParams.keys()].some((key) => key !== "page" && key !== "per_page")
    )
      return null;
    const page = Number(values[0]);
    if (!Number.isSafeInteger(page)) return null;
    pages.set(parts[2], page);
  }
  return pages;
}

function indeterminate(httpStatus, reason) {
  return { status: "INDETERMINATE", httpStatus, reason };
}

function observeRules(read, repository, branch, path) {
  const types = new Set();
  const rulesets = new Set();
  let total = 0;
  let knownLast;
  for (let page = 1; page <= maxPages; page++) {
    const { httpStatus, error, body, link } = read(`${path}?per_page=${pageSize}&page=${page}`);
    const incomplete = (reason) => ({ ...indeterminate(httpStatus, reason), pagesRead: page - 1 });
    if (error) return incomplete(error);
    if (
      !Array.isArray(body) ||
      body.length > pageSize ||
      body.some(
        (rule) =>
          typeof rule?.type !== "string" ||
          !/^[a-z][a-z0-9_]{0,63}$/.test(rule.type) ||
          !Number.isSafeInteger(rule.ruleset_id) ||
          rule.ruleset_id < 1,
      )
    )
      return incomplete("invalid_rules");
    const pages = rulePageLinks(link, repository, branch);
    const next = pages?.get("next");
    const last = pages?.get("last");
    if (
      !pages ||
      (pages.has("prev") && pages.get("prev") !== page - 1) ||
      (pages.has("first") && pages.get("first") !== 1) ||
      (last !== undefined && knownLast !== undefined && last !== knownLast) ||
      (next !== undefined && next !== page + 1)
    )
      return incomplete("invalid_pagination");
    knownLast ??= last;
    if ((knownLast !== undefined && (next ?? page) > knownLast) || (!next && knownLast > page))
      return incomplete("invalid_pagination");
    if (body.length === 0 && (next || page > 1)) return incomplete("invalid_pagination");
    if (!link && body.length === pageSize) return incomplete("unconfirmed_last_page");

    for (const rule of body) {
      types.add(rule.type);
      rulesets.add(rule.ruleset_id);
    }
    total += body.length;
    if (!next)
      return {
        status: "OBSERVED",
        httpStatus,
        pagesRead: page,
        ruleCount: total,
        rulesetCount: rulesets.size,
        types: [...types].sort(),
      };
  }
  return { ...indeterminate(200, "page_limit_exceeded"), pagesRead: maxPages };
}

function observeClassic(read, repository, branch, path) {
  const { httpStatus, error, body } = read(path);
  if (error) return indeterminate(httpStatus, error);
  const url = endpointUrl(body?.url, repository, `branches/${branch}/protection`);
  const settings = body?.required_status_checks;
  const checks = settings?.checks ?? settings?.contexts;
  const reviews = body?.required_pull_request_reviews;
  const approvalCount = reviews?.required_approving_review_count;
  const enforceAdmins = body?.enforce_admins?.enabled;
  if (
    !url ||
    url.search ||
    (settings != null &&
      (!Array.isArray(checks) ||
        checks.some((entry) =>
          settings.checks == null ? typeof entry !== "string" : typeof entry?.context !== "string",
        ))) ||
    (reviews != null && (!Number.isSafeInteger(approvalCount) || approvalCount < 0)) ||
    (body.enforce_admins != null && typeof enforceAdmins !== "boolean")
  )
    return indeterminate(httpStatus, "invalid_protection");
  return {
    status: "OBSERVED",
    httpStatus,
    requiredStatusCheckCount: checks?.length ?? null,
    requiredApprovingReviewCount: approvalCount ?? null,
    enforceAdmins: enforceAdmins ?? null,
  };
}

export function inspectGithubBranch({ repository, branch, expectedSha }, run = spawnSync) {
  if (
    !validRepositoryName(repository) ||
    !validBranch(branch) ||
    typeof expectedSha !== "string" ||
    !sha.test(expectedSha)
  )
    throw new TypeError("Dépôt owner/repo, branche et SHA complet en minuscules requis.");

  const base = `repos/${repository}`;
  const branchPath = `${base}/branches/${encodeURIComponent(branch)}`;
  const rulesPath = `${base}/rules/branches/${encodeURIComponent(branch)}`;
  const read = (endpoint) => readGithub(run, endpoint);
  const checkedAt = new Date().toISOString();
  const branchBefore = observeBranch(read, repository, branch, branchPath);
  const report = {
    format: "crewmunk-e5-github-branch/v1",
    apiVersion,
    checkedAt,
    target: { repository, branch, expectedSha },
    status: "INDETERMINATE",
    branchBefore,
  };
  if (!branchBefore.sha) return report;
  if (branchBefore.sha !== expectedSha) return { ...report, status: "BASE_CHANGED" };

  const activeRules = observeRules(read, repository, branch, rulesPath);
  const classicProtection = observeClassic(read, repository, branch, `${branchPath}/protection`);
  const branchAfter = observeBranch(read, repository, branch, branchPath);
  if (branchAfter.sha && branchAfter.sha !== expectedSha) report.status = "BASE_CHANGED";
  else if (
    branchAfter.sha &&
    branchAfter.protected === branchBefore.protected &&
    activeRules.status === "OBSERVED" &&
    classicProtection.status === "OBSERVED"
  )
    report.status = "OBSERVED";
  return { ...report, activeRules, classicProtection, branchAfter };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 5) throw new TypeError();
    const [repository, branch, expectedSha] = process.argv.slice(2);
    const report = inspectGithubBranch({ repository, branch, expectedSha });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.status === "OBSERVED" ? 0 : 1;
  } catch {
    console.error(
      "Usage : node quality/e5/github-branch-inspection.mjs OWNER/REPO BRANCHE SHA_COMPLET",
    );
    process.exitCode = 1;
  }
}
