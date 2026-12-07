import assert from "node:assert/strict";
import test from "node:test";
import { inspectGithubChecks } from "./github-check-inspection.mjs";

const sha = "a".repeat(40);
const requirement = { context: "private build/run", appId: 73 };
const target = { repository: "owner/repo", sha };
const required = { ...target, requiredChecks: [requirement] };

function check(changes) {
  return {
    id: 1,
    head_sha: sha,
    name: requirement.context,
    app: { id: 73 },
    status: "completed",
    conclusion: "success",
    ...changes,
    url: changes?.url ?? `https://api.github.com/repos/owner/repo/check-runs/${changes?.id ?? 1}`,
  };
}

function response(
  runs,
  { status = 200, total = runs.length, headers = "", name = "owner/repo" } = {},
) {
  let requests = 0;
  return (command, args) => {
    requests++;
    assert.equal(command, "gh");
    assert.equal(args[args.indexOf("--method") + 1], "GET");
    if (requests === 1) {
      assert.equal(args.at(-1), "repos/owner/repo");
      const body = JSON.stringify({ id: 91, full_name: name });
      return { stdout: `HTTP/2 200\r\n\r\n${body}`, status: 0 };
    }
    assert.equal(requests, 2);
    assert.equal(args.at(-1), `repositories/91/commits/${sha}/check-runs?filter=all&per_page=100`);
    const body = JSON.stringify({ check_runs: runs, total_count: total });
    return { stdout: `HTTP/2 ${status}\r\n${headers}\r\n${body}`, status: status === 200 ? 0 : 1 };
  };
}

test("un check terminé avec succès correspond au contexte, à l’application et au commit", () => {
  const result = inspectGithubChecks(required, response([check()]));
  assert.equal(result.status, "CHECKS_MATCHED");
  assert.equal(result.counts.matched, 1);
  assert.equal(JSON.stringify(result).includes(requirement.context), false);
});

test("une liste sans politique est une observation, y compris lorsqu’elle est vide", () => {
  const result = inspectGithubChecks(target, response([]));
  assert.equal(result.status, "OBSERVED");
  assert.equal(result.requiredCount, 0);
  assert.equal(result.observedCount, 0);
});

test("un résultat d’une autre application, sans application ou de nom différent est insuffisant", () => {
  const runs = [
    check({ app: { id: 74 } }),
    check({ id: 2, app: null }),
    check({ id: 3, name: requirement.context.toUpperCase() }),
  ];
  const result = inspectGithubChecks(required, response(runs));
  assert.equal(result.status, "CHECKS_UNSATISFIED");
  assert.equal(result.counts.missingOrWrongApp, 1);
});

test("deux checks correspondants sont ambigus et un check ignoré ou en cours est insuffisant", () => {
  const result = inspectGithubChecks(required, response([check(), check({ id: 2 })]));
  assert.equal(result.status, "CHECKS_UNSATISFIED");
  assert.equal(result.counts.ambiguous, 1);
  for (const changes of [
    { conclusion: "skipped" },
    { conclusion: "failure" },
    { status: "in_progress", conclusion: null },
  ]) {
    const current = inspectGithubChecks(required, response([check(changes)]));
    assert.equal(current.status, "CHECKS_UNSATISFIED");
    assert.equal(current.counts.incompleteOrUnsuccessful, 1);
  }
});

test("un autre commit, un identifiant répété et une page incomplète sont indéterminés", () => {
  for (const run of [
    response([check({ head_sha: "b".repeat(40) })]),
    response([check(), check()]),
    response([check()], { total: 2 }),
    response([check()], { total: 100 }),
    response([check()], { headers: 'Link: <https://example.com/page/2>; rel="next"\r\n' }),
  ]) {
    assert.equal(inspectGithubChecks(required, run).status, "INDETERMINATE");
  }
});

test("un dépôt renommé est refusé avant lecture des checks", () => {
  const result = inspectGithubChecks(required, response([check()], { name: "owner/renamed" }));
  assert.equal(result.status, "INDETERMINATE");
  assert.equal(result.reason, "unexpected_repository");
});

test("le lien canonique d’un check doit désigner le dépôt et le résultat exacts", () => {
  for (const url of [
    "https://api.github.com/repos/owner/renamed/check-runs/1",
    "https://api.github.com/repos/owner/repo/check-runs/2",
    "https://api.github.com/repositories/92/check-runs/1",
    "https://example.org/repos/owner/repo/check-runs/1",
  ]) {
    assert.equal(inspectGithubChecks(required, response([check({ url })])).status, "INDETERMINATE");
  }
  const canonical = check({ url: "https://api.github.com/repositories/91/check-runs/1" });
  assert.equal(inspectGithubChecks(required, response([canonical])).status, "CHECKS_MATCHED");
});

test("un refus GitHub est indéterminé sans inclure le corps", () => {
  const result = inspectGithubChecks(required, response([check()], { status: 403 }));
  assert.equal(result.status, "INDETERMINATE");
  assert.equal(result.httpStatus, 403);
  assert.equal(JSON.stringify(result).includes(requirement.context), false);
});

test("une cible invalide ou une politique ambiguë est rejetée avant réseau", () => {
  for (const options of [
    { ...required, repository: "owner/.." },
    { ...required, sha: "main" },
    { ...required, requiredChecks: [{ ...requirement, appId: -1 }] },
    { ...required, requiredChecks: [{ ...requirement, context: "test\nsecond" }] },
    { ...required, requiredChecks: [requirement, { ...requirement, appId: 74 }] },
  ]) {
    assert.throws(
      () => inspectGithubChecks(options, () => assert.fail("appel réseau inattendu")),
      TypeError,
    );
  }
});
