import assert from "node:assert/strict";
import test from "node:test";
import { inspectGithubBranch } from "./github-branch-inspection.mjs";

const expectedSha = "a".repeat(40);
const otherSha = "b".repeat(40);
const repository = "example/rehearsal";
const branch = "release/pilote";
const target = { repository, branch, expectedSha };
const api = "https://api.github.com";
const branchPath = `repos/${repository}/branches/release%2Fpilote`;
const rulesPath = `repos/${repository}/rules/branches/release%2Fpilote`;
const protectionPath = `${branchPath}/protection`;
const rulesPage = (page) => `${rulesPath}?per_page=100&page=${page}`;
const secret = "témoin-à-exclure-des-reçus";

function response(endpoint, body, { status = 200, link } = {}) {
  return {
    endpoint,
    result: {
      status: status === 200 ? 0 : 1,
      stdout: [
        `HTTP/2.0 ${status} Fixture\ncontent-type: application/json\r\n`,
        ...(link ? [`Link: ${link}\r\n`] : []),
        "\r\n",
        JSON.stringify(body),
      ].join(""),
      stderr: secret,
    },
  };
}

function branchResponse(sha = expectedSha, protection = true, url = `${api}/${branchPath}`) {
  return response(branchPath, {
    name: branch,
    _links: { self: url },
    commit: { sha, message: secret },
    protected: protection,
  });
}

const classic = response(protectionPath, {
  url: `${api}/${protectionPath}`,
  required_status_checks: { checks: [{ context: secret, app_id: 15 }] },
  required_pull_request_reviews: {
    required_approving_review_count: 2,
    dismissal_restrictions: { users: [secret] },
  },
  enforce_admins: { enabled: true },
});

function inspect(fixtures, input = target) {
  let index = 0;
  const report = inspectGithubBranch(input, (command, args, options) => {
    assert.equal(command, "gh");
    const expected = fixtures[index++];
    assert.ok(expected, "aucune requête supplémentaire attendue");
    assert.deepEqual(args.slice(0, 6), [
      "api",
      "--hostname",
      "github.com",
      "--method",
      "GET",
      "--include",
    ]);
    assert.equal(args.at(-1), expected.endpoint);
    assert.equal(options.shell, undefined);
    assert.deepEqual(options.stdio, ["ignore", "pipe", "pipe"]);
    assert.ok(options.timeout > 0 && options.maxBuffer > 0);
    return expected.result;
  });
  assert.equal(index, fixtures.length);
  assert.equal(JSON.stringify(report).includes(secret), false);
  assert.equal("mergeEligible" in report, false);
  return report;
}

const rule = (type, id) => ({
  type,
  ruleset_id: id,
  ruleset_source: secret,
  parameters: { witness: secret },
});

test("lit toutes les pages d’un même dépôt puis vérifie de nouveau le SHA", () => {
  const report = inspect([
    branchResponse(),
    response(rulesPage(1), [rule("pull_request", 1)], {
      link: `<${api}/repositories/13/rules/branches/release%2Fpilote?per_page=100&page=2>; rel="next"`,
    }),
    response(rulesPage(2), [rule("required_status_checks", 1), rule("non_fast_forward", 2)]),
    classic,
    branchResponse(),
  ]);
  assert.equal(report.status, "OBSERVED");
  assert.deepEqual(report.branchBefore, { httpStatus: 200, sha: expectedSha, protected: true });
  assert.deepEqual(report.branchAfter, report.branchBefore);
  assert.deepEqual(report.activeRules, {
    status: "OBSERVED",
    httpStatus: 200,
    pagesRead: 2,
    ruleCount: 3,
    rulesetCount: 2,
    types: ["non_fast_forward", "pull_request", "required_status_checks"],
  });
  assert.deepEqual(report.classicProtection, {
    status: "OBSERVED",
    httpStatus: 200,
    requiredStatusCheckCount: 1,
    requiredApprovingReviewCount: 2,
    enforceAdmins: true,
  });
});

test("les champs absents de protection classique restent inconnus", () => {
  const report = inspect([
    branchResponse(),
    response(rulesPage(1), []),
    response(protectionPath, { url: `${api}/${protectionPath}` }),
    branchResponse(),
  ]);
  assert.equal(report.classicProtection.requiredStatusCheckCount, null);
});

test("les réponses 403/404 laissent la couverture indéterminée même si la branche indique false", () => {
  for (const status of [403, 404]) {
    const report = inspect([
      branchResponse(expectedSha, false),
      response(rulesPage(1), { message: secret }, { status }),
      response(protectionPath, { message: "Branch not protected" }, { status }),
      branchResponse(expectedSha, false),
    ]);
    assert.equal(report.status, "INDETERMINATE");
    assert.equal(report.branchAfter.protected, false);
    assert.equal(report.activeRules.status, "INDETERMINATE");
    assert.equal(report.activeRules.httpStatus, status);
    assert.equal(report.classicProtection.status, "INDETERMINATE");
    assert.equal(report.classicProtection.httpStatus, status);
    assert.equal(report.activeRules.ruleCount, undefined);
  }
  const report = inspect([
    branchResponse(expectedSha, false),
    response(rulesPage(1), []),
    response(protectionPath, { message: secret }, { status: 404 }),
    branchResponse(expectedSha, false),
  ]);
  assert.equal(report.status, "INDETERMINATE");
  assert.equal(report.activeRules.ruleCount, 0);
  assert.equal(report.classicProtection.status, "INDETERMINATE");
});

test("refuse une base différente au début ou à la relecture", () => {
  assert.equal(inspect([branchResponse(otherSha)]).status, "BASE_CHANGED");
  const report = inspect([
    branchResponse(),
    response(rulesPage(1), []),
    classic,
    branchResponse(otherSha),
  ]);
  assert.equal(report.status, "BASE_CHANGED");
  assert.equal(report.branchAfter.sha, otherSha);
});

test("une branche renommée dans un autre dépôt ne correspond pas à la cible explicite", () => {
  const report = inspect([
    branchResponse(expectedSha, true, `${api}/repos/example/autre/branches/release%2Fpilote`),
  ]);
  assert.equal(report.status, "INDETERMINATE");
  assert.equal(report.branchBefore.httpStatus, 200);
});

test("pagination interrompue ou incohérente : aucun total affirmé", () => {
  for (const followup of [
    response(rulesPage(2), { message: secret }, { status: 403 }),
    response(rulesPage(2), [rule("non_fast_forward", 2)]),
  ]) {
    const report = inspect([
      branchResponse(),
      response(rulesPage(1), [rule("pull_request", 1)], {
        link: `<${api}/${rulesPage(2)}>; rel="next", <${api}/${rulesPage(3)}>; rel="last"`,
      }),
      followup,
      classic,
      branchResponse(),
    ]);
    assert.equal(report.status, "INDETERMINATE");
    assert.equal(report.activeRules.status, "INDETERMINATE");
    assert.equal(report.activeRules.pagesRead, 1);
    assert.equal(report.activeRules.ruleCount, undefined);
  }
});

test("un lien de pagination hors de la cible ou cyclique ne déclenche pas de requête", () => {
  for (const url of [
    `https://outside.invalid/${rulesPage(2)}`,
    `${api}/repos/example/autre/rules/branches/release%2Fpilote?per_page=100&page=2`,
    `${api}/${rulesPage(1)}`,
  ]) {
    const report = inspect([
      branchResponse(),
      response(rulesPage(1), [rule("pull_request", 1)], { link: `<${url}>; rel="next"` }),
      classic,
      branchResponse(),
    ]);
    assert.equal(report.status, "INDETERMINATE");
    assert.equal(report.activeRules.reason, "invalid_pagination");
  }
});

test("les arguments non épinglés ou hors du domaine n’ouvrent aucun transport", () => {
  for (const override of [
    { repository: "https://github.com/example/rehearsal" },
    { repository: "example/..", branch: "main" },
    { expectedSha: "1234567" },
    { branch: "release/../main" },
    { branch: "--help" },
  ]) {
    assert.throws(() => inspect([], { ...target, ...override }), { name: "TypeError" });
  }
});

test("une page pleine dont la fin reste incertaine ne vaut pas inventaire complet", () => {
  const report = inspect([
    branchResponse(),
    response(
      rulesPage(1),
      Array.from({ length: 100 }, (_, index) => rule("pull_request", index + 1)),
    ),
    classic,
    branchResponse(),
  ]);
  assert.equal(report.status, "INDETERMINATE");
  assert.equal(report.activeRules.reason, "unconfirmed_last_page");
});

test("un code 200 ne valide pas un processus interrompu ou un JSON incomplet", () => {
  for (const result of [
    { status: null, signal: "SIGTERM", stdout: response(branchPath, {}).result.stdout },
    { status: 1, stdout: branchResponse().result.stdout },
    { status: 0, stdout: 'HTTP/2.0 200 Fixture\n\r\n{"partie":' },
  ]) {
    const report = inspect([{ endpoint: branchPath, result }]);
    assert.equal(report.status, "INDETERMINATE");
    assert.equal(report.branchBefore.sha, undefined);
  }
});
