import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assessmentKey, readGrant } from "./dist/contract.mjs";
import { inspectReview } from "./repository.mjs";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = /^[a-f0-9]{64}$/;
const operationPath = /^\/v2\/operations\/([^/]+)$/;
const bodyLimit = 16_384;
const digest = (text) => createHash("sha256").update(text).digest();
const refusal = (status, reason) => ({
  status,
  data: { decision: "blocked", reason, written: false },
});

function targetFor(forge, approved, diffDigest) {
  const { entry, policy, policyDigest, mandateDigest } = approved;
  const { grant, audience, baseSha, headSha } = entry;
  return {
    instance: `${forge}.com`,
    projectId: policy.projectId,
    requestId: grant.requestId,
    repository: {
      id: policy.repositoryId,
      fullName: policy.fullName,
      visibility: policy.visibility,
    },
    pull: {
      id: grant.autoMerge.pullId,
      number: grant.number,
      baseRef: `refs/heads/${policy.baseRef}`,
      headRef: `refs/heads/${grant.autoMerge.headRef}`,
      baseSha,
      headSha,
    },
    ruleRevision: grant.revision,
    autoMerge: {
      policyRevision: policy.revision,
      policyDigest,
      mandateDigest,
      diffDigest,
      audience,
    },
  };
}

export async function evaluate(route, body, settings, inspect = inspectReview) {
  const assessment = route === "assess";
  const target = body?.target;
  const key = assessmentKey.safeParse(
    assessment
      ? body
      : {
          projectId: target?.projectId,
          requestId: target?.requestId,
          repositoryId: target?.repository?.id,
          number: target?.pull?.number,
        },
  );
  if (!key.success) return refusal(400, "INVALID_REQUEST");
  const { configDir, stateDir, forge } = settings;
  const current = () => readGrant(join(configDir, "manifest.json"), forge, key.data);
  const approved = await current();
  if (!approved) return refusal(403, "NO_ACTIVE_MANDATE");
  if (!assessment) {
    const claimed = target?.autoMerge?.diffDigest;
    if (
      typeof claimed !== "string" ||
      !sha256.test(claimed) ||
      !isDeepStrictEqual(target, targetFor(forge, approved, claimed))
    ) {
      return refusal(412, "TARGET_OR_MANDATE_MISMATCH");
    }
  }

  const { entry, policy, mandateDigest, policyDigest } = approved;
  const seen = await inspect({
    forge,
    stateDir,
    configDir,
    fullName: policy.fullName,
    baseRef: policy.baseRef,
    headRef: entry.grant.autoMerge.headRef,
    number: entry.grant.number,
    allowedPaths: policy.allowedPaths,
  });
  if (!isDeepStrictEqual(approved, await current())) return refusal(403, "MANDATE_CHANGED");
  if (seen.headSha !== entry.headSha || seen.baseSha !== entry.baseSha)
    return refusal(412, "REFS_CHANGED");
  const evidence = { ...seen, policyDigest, mandateDigest, written: false };
  if (seen.protectedControl || !seen.diffDigest) {
    return {
      status: assessment ? 200 : 422,
      data: {
        ...evidence,
        decision: seen.protectedControl ? "ineligible" : "unclassified",
        reason: seen.protectedControl ? "PROTECTED_CONTROL_CHANGED" : "R0_NOT_ESTABLISHED",
      },
    };
  }
  if (assessment)
    return { status: 200, data: { ...evidence, decision: "eligible", reason: "DOCUMENTATION_R0" } };
  if (target.autoMerge.diffDigest !== seen.diffDigest) return refusal(412, "DIFF_DIGEST_MISMATCH");

  // Hosted merge APIs cannot bind the named target, current permissions and Crewmunk revocations at the write.
  return {
    status: 412,
    data: { ...evidence, decision: "blocked", reason: "ATOMIC_MERGE_UNAVAILABLE" },
  };
}

async function readBody(request) {
  if (request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    return null;
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > bodyLimit) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

export function createHandler(settings, bearer, inspect = inspectReview, audit = console.info) {
  if (!/^[\w.~+/-]{32,1024}$/.test(bearer)) throw Error("Invalid service credential");
  const expected = digest(`Bearer ${bearer}`);
  let busy = false;
  return async function handle(request, response) {
    const challenge = request.headersDistinct["x-crewmunk-nonce"];
    const nonce = challenge?.length === 1 && uuid.test(challenge[0]) ? challenge[0] : undefined;
    let route;
    function answer(status, data) {
      const result = { ...(nonce && { nonce }), ...data };
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      response.end(JSON.stringify(result));
      if (route)
        audit(
          JSON.stringify({ route, nonce, status, decision: data.decision, reason: data.reason }),
        );
    }
    if (request.method === "GET" && request.url === "/readyz") {
      return answer(200, { status: "ready", nativeAtomicMerge: false });
    }
    const authorization = request.headersDistinct.authorization;
    if (authorization?.length !== 1 || !timingSafeEqual(expected, digest(authorization[0]))) {
      return answer(401, { reason: "UNAUTHORIZED" });
    }
    if (!nonce) return answer(400, { reason: "INVALID_NONCE" });
    const operation = operationPath.exec(request.url)?.[1];
    if (operation && uuid.test(operation) && request.method === "GET") {
      // This backend never accepts a native write, so there is no completed operation to recover.
      return answer(404, { reason: "UNKNOWN_OPERATION" });
    }
    if (request.method === "POST" && request.url === "/v2/assessments") route = "assess";
    else if (request.method === "POST" && request.url === "/v2/qualifications") route = "qualify";
    else if (request.method === "PUT" && operation && uuid.test(operation)) route = "integrate";
    else return answer(404, { reason: "NOT_FOUND" });
    if (busy) return answer(429, { reason: "BUSY" });
    busy = true;
    try {
      const body = await readBody(request);
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        (route === "qualify" && !isDeepStrictEqual(Object.keys(body), ["target"])) ||
        (route === "integrate" &&
          (body.operation !== operation ||
            typeof body.ruleDigest !== "string" ||
            !sha256.test(body.ruleDigest) ||
            !isDeepStrictEqual(Object.keys(body).sort(), ["operation", "ruleDigest", "target"])))
      ) {
        return answer(400, { reason: "INVALID_REQUEST" });
      }
      const { status, data } = await evaluate(route, body, settings, inspect);
      return answer(status, data);
    } catch {
      return answer(503, {
        decision: "unavailable",
        reason: "OBSERVATION_UNAVAILABLE",
        written: false,
      });
    } finally {
      busy = false;
    }
  };
}

if (import.meta.main) {
  const forge = process.argv[2];
  const configDir = process.env.CREWMUNK_FORGE07_CONFIG;
  const stateDir = process.env.CREWMUNK_FORGE07_STATE;
  if (!["github", "gitlab"].includes(forge) || !configDir || !stateDir)
    throw Error("Invalid service configuration");
  const server = createServer(
    {
      cert: readFileSync(join(configDir, "tls.crt")),
      key: readFileSync(join(configDir, "tls.key")),
      minVersion: "TLSv1.2",
      maxHeaderSize: 8192,
      headersTimeout: 10_000,
      requestTimeout: 15_000,
    },
    createHandler(
      { forge, configDir, stateDir },
      readFileSync(join(configDir, "bearer"), "utf8").trim(),
    ),
  );
  server.setTimeout(20_000, (socket) => socket.destroy());
  server.listen(forge === "github" ? 19471 : 19472, "127.0.0.1");
}
