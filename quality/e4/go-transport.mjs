// One-shot probe only. Admission is a TRUSTED CALLER'S fresh UI attestation, not
// automatic account verification. No CLI, auth/config discovery, or key persistence.
// admission: kind, reviewedAt, evidenceRef, workspaceRef, memberRef, keyKind,
// keyPrefix, keyExpiresAt (ISO or 'never'), permission, allocationCoverage, quota,
// extraUsage, model, region, billingMode, maximumEur. Review freshness: 15 minutes.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { constants, closeSync, fsyncSync, lstatSync, openSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { acquireRecipeLock } from "../e2/lifecycle-control.mjs";
import { GO_PROBE_MARKER, consumedGoProbeDigest, lotCarry } from "./budget.mjs";
import { buildProbePlan, inspectReceipt } from "./go-probe.mjs";
import {
  BOUND_GO_PROBE_RECEIPT,
  goProbeStatePaths,
  persistGoProbeReceipt,
  readBoundGoProbeReceipt,
} from "./go-receipt.mjs";
import { GO_TLS_TARGET, GoTlsError, openPinnedGoResponse } from "./go-tls-response.mjs";
const ref = (value) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,96}$/.test(value);
function admitted(a, now) {
  if (
    !a ||
    a.kind !== "trusted-console-ui-review" ||
    !ref(a.evidenceRef) ||
    !ref(a.workspaceRef) ||
    !ref(a.memberRef) ||
    typeof a.reviewedAt !== "string" ||
    typeof a.keyExpiresAt !== "string"
  )
    return false;
  const reviewed = Date.parse(a.reviewedAt);
  const expiry = a.keyExpiresAt === "never" ? Number.POSITIVE_INFINITY : Date.parse(a.keyExpiresAt);
  return (
    Number.isFinite(reviewed) &&
    reviewed <= now &&
    now - reviewed <= 900000 &&
    expiry >= now + 30000 &&
    a.keyKind === "personal" &&
    typeof a.keyPrefix === "string" &&
    /^[A-Za-z0-9_-]{12,32}$/.test(a.keyPrefix) &&
    a.permission === "models.request" &&
    a.allocationCoverage === "covered-member" &&
    a.quota === "available" &&
    a.extraUsage === "off" &&
    a.model === "deepseek-v4.1-flash" &&
    a.region === "allowed" &&
    a.billingMode === "go-included-only" &&
    a.maximumEur === 5
  );
}
function matchesKey(secret, keyPrefix) {
  return (
    typeof secret === "string" &&
    /^[A-Za-z0-9_-]{24,512}$/.test(secret) &&
    secret.length > keyPrefix.length &&
    timingSafeEqual(Buffer.from(secret.slice(0, keyPrefix.length)), Buffer.from(keyPrefix))
  );
}

function bindProbeResult(stateRoot, review, secret, markerSha256, result) {
  return createHmac("sha256", secret)
    .update(
      JSON.stringify([
        BOUND_GO_PROBE_RECEIPT,
        markerSha256,
        stateRoot,
        review.workspaceRef,
        review.memberRef,
        result,
      ]),
    )
    .digest();
}

function reviewStillValid(options, review, now) {
  return (
    admitted(review, now) &&
    Object.keys(review).every((key) => options.admission?.[key] === review[key])
  );
}

async function readCostAssurance(getCostAssurance, review, signal) {
  if (typeof getCostAssurance !== "function") return null;
  const { workspaceRef, memberRef, keyPrefix } = review;
  try {
    const assurance = await getCostAssurance(
      Object.freeze({ workspaceRef, memberRef, keyPrefix }),
      signal,
    );
    if (
      assurance?.kind !== "go-included-enforced" ||
      assurance.maximumChargeMicros !== 0 ||
      assurance.workspaceRef !== workspaceRef ||
      assurance.memberRef !== memberRef ||
      assurance.keyPrefix !== keyPrefix ||
      !ref(assurance.evidenceRef) ||
      assurance.evidenceRef === review.evidenceRef ||
      typeof assurance.validUntil !== "string"
    )
      return null;
    const expiresAt = Date.parse(assurance.validUntil);
    if (!Number.isFinite(expiresAt) || new Date(expiresAt).toISOString() !== assurance.validUntil)
      return null;
    return { evidenceRef: assurance.evidenceRef, expiresAt };
  } catch {
    return null;
  }
}

// Read-only check for the trusted host. The binding does not grant permission to dispatch.
export async function checkGoPilotProfile(options) {
  const { secret: _secret, ...result } = await matchGoPilotProfile(options);
  return result;
}

async function matchGoPilotProfile(options) {
  const stop = (reason) => ({ status: "STOP", reason, admissionGranted: false });
  try {
    const { stateRoot, getKey } = options ?? {};
    const review = { ...options?.admission };
    const now = Date.now();
    if (now < GO_PROBE_MARKER.firstAt) return stop("TOO_EARLY");
    if (!admitted(review, now) || typeof getKey !== "function") return stop("ADMISSION_REQUIRED");
    const previous = readBoundGoProbeReceipt(stateRoot);
    if (!previous) return stop("PROBE_UNQUALIFIED");
    let secret;
    try {
      secret = await getKey();
    } catch {
      return stop("KEY_UNAVAILABLE");
    }
    const checkedAt = Date.now();
    if (checkedAt < GO_PROBE_MARKER.firstAt) return stop("TOO_EARLY");
    if (!reviewStillValid(options, review, checkedAt)) return stop("ADMISSION_REQUIRED");
    const receipt = readBoundGoProbeReceipt(stateRoot);
    if (!receipt || receipt.markerSha256 !== previous.markerSha256)
      return stop("PROBE_UNQUALIFIED");
    if (
      !matchesKey(secret, review.keyPrefix) ||
      !timingSafeEqual(
        bindProbeResult(stateRoot, review, secret, receipt.markerSha256, receipt.result),
        Buffer.from(receipt.profileProof, "hex"),
      )
    )
      return stop("PROFILE_BINDING_FAILED");
    return { status: "PROFILE_MATCH", admissionGranted: false, secret };
  } catch {
    return stop("PROBE_UNQUALIFIED");
  }
}

/**
 * Per-call pilot gate for the trusted relay: a PROFILE_MATCH for this root and key, then a
 * zero-charge cost assurance valid until coverUntil (a time, or a function giving it once the key
 * is read). Returns the key in memory only, and a
 * recheck the relay runs after the TLS handshake and before sending auth and body.
 */
export async function admitGoPilotCall(options, coverUntil, signal) {
  const review = { ...options?.admission };
  const profile = await matchGoPilotProfile(options);
  if (profile.status !== "PROFILE_MATCH") return { reason: profile.reason };
  const { getCostAssurance } = options;
  const until = typeof coverUntil === "function" ? coverUntil() : coverUntil;
  const covers = (assurance) => assurance !== null && assurance.expiresAt >= until;
  const assurance = await readCostAssurance(getCostAssurance, review, signal);
  if (!covers(assurance)) return { reason: "COST_ASSURANCE_REQUIRED" };
  return {
    secret: profile.secret,
    async recheck(tlsSignal) {
      if (!reviewStillValid(options, review, Date.now())) return "ADMISSION_REQUIRED";
      const fresh =
        options.getCostAssurance === getCostAssurance
          ? await readCostAssurance(getCostAssurance, review, tlsSignal)
          : null;
      if (
        !covers(fresh) ||
        fresh.evidenceRef !== assurance.evidenceRef ||
        fresh.expiresAt !== assurance.expiresAt
      )
        return "COST_ASSURANCE_REQUIRED";
      if (!reviewStillValid(options, review, Date.now())) return "ADMISSION_REQUIRED";
    },
  };
}

/**
 * The trusted host supplies getKey() and separately resolves current evidence
 * of an enforced zero marginal charge through getCostAssurance(subject, signal).
 * The second parameter is solely a trusted in-memory test fixture. If supplied,
 * both request and clock are mandatory; it can never fall back to native HTTPS.
 */
export async function runGoProbe(options, fixture) {
  let consumed = false;
  let secret = "";
  const exchange = new AbortController();
  let expired = false;
  let timer;
  let lock;
  let stateRoot;
  let markerSha256;
  let profileProof;
  const transport = fixture ? "IN_MEMORY_FIXTURE" : "PINNED_TLS_REQUEST";
  const result = (receipt) => ({
    ...receipt,
    attemptConsumed: consumed,
    transport,
    accountVerifiedByCode: false,
    pilotQualified: false,
  });
  const stop = (reason) => result({ status: "STOP", reason, admissionGranted: false });
  if (
    fixture &&
    (typeof fixture.request !== "function" ||
      fixture.request === httpsRequest ||
      typeof fixture.now !== "function" ||
      (fixture.timeoutMs !== undefined &&
        (!Number.isSafeInteger(fixture.timeoutMs) ||
          fixture.timeoutMs < 1 ||
          fixture.timeoutMs > 30000)))
  )
    return stop("FIXTURE_DEPENDENCIES_REQUIRED");
  const now = fixture?.now ?? Date.now;
  const send = fixture?.request ?? httpsRequest;
  const timeoutMs = fixture?.timeoutMs ?? 30000;
  const started = performance.now();
  const outOfTime = () => expired || performance.now() - started >= timeoutMs;
  const checkTime = () => {
    if (outOfTime()) throw new Error("DEADLINE");
  };
  const execute = async () => {
    try {
      const current = now();
      if (!Number.isFinite(current) || current < GO_PROBE_MARKER.firstAt) return stop("TOO_EARLY");
      const review = { ...options?.admission };
      if (
        !options ||
        Object.keys(options).some(
          (k) => !["stateRoot", "admission", "getKey", "getCostAssurance"].includes(k),
        ) ||
        typeof options.getKey !== "function" ||
        !admitted(review, current)
      )
        return stop("ADMISSION_REQUIRED");
      const plan = buildProbePlan();
      const bytes = Buffer.from(JSON.stringify(plan.request.body));
      if (
        plan.request.url !== GO_TLS_TARGET ||
        plan.request.method !== "POST" ||
        createHash("sha256").update(bytes).digest("hex") !== GO_PROBE_MARKER.bodySha256
      )
        return stop("PLAN_CHANGED");
      let marker;
      try {
        stateRoot = options.stateRoot;
        const paths = goProbeStatePaths(stateRoot);
        marker = paths.marker;
        // D50: the probe counts in a lot carried from its predecessor root, or it does not run.
        if (!lotCarry(stateRoot)) return stop("CARRY_REQUIRED");
        lock = acquireRecipeLock(stateRoot);
        if (consumedGoProbeDigest(stateRoot)) {
          consumed = true;
          return stop("ALREADY_CONSUMED");
        }
        if (lstatSync(paths.receipt, { throwIfNoEntry: false })) return stop("STATE_INVALID");
        if (lstatSync(path.join(stateRoot, "budget.json"), { throwIfNoEntry: false }))
          return stop("BUDGET_ALREADY_OPEN");
      } catch (error) {
        return stop(error.code === "EEXIST" ? "STATE_BUSY" : "STATE_INVALID");
      }
      const { getCostAssurance } = options;
      const readAssurance = (signal) =>
        options.getCostAssurance === getCostAssurance
          ? readCostAssurance(getCostAssurance, review, signal)
          : null;
      const sendRefusal = (current) => {
        if (outOfTime()) return "REQUEST_TIMEOUT";
        if (!Number.isFinite(current) || current < GO_PROBE_MARKER.firstAt) return "TOO_EARLY";
        if (!reviewStillValid(options, review, current)) return "ADMISSION_REQUIRED";
      };
      const assuranceCoversExchange = (assurance, at) =>
        assurance &&
        assurance.expiresAt >= at + timeoutMs &&
        options.getCostAssurance === getCostAssurance;
      const assurance = await readAssurance(exchange.signal);
      const keyReadAt = now();
      const keyRefusal = sendRefusal(keyReadAt);
      if (keyRefusal) return stop(keyRefusal);
      if (!assuranceCoversExchange(assurance, keyReadAt)) return stop("COST_ASSURANCE_REQUIRED");
      try {
        secret = await options.getKey();
      } catch {
        return stop("KEY_UNAVAILABLE");
      }
      checkTime();
      // A slow Keychain dialog must not consume the probe: the marker, TLS and the answer get at
      // least two thirds of the window.
      if (performance.now() - started > timeoutMs / 3) return stop("KEY_READ_SLOW");
      const dispatchAt = now();
      if (!Number.isFinite(dispatchAt) || dispatchAt < GO_PROBE_MARKER.firstAt)
        return stop("TOO_EARLY");
      if (!reviewStillValid(options, review, dispatchAt)) return stop("ADMISSION_REQUIRED");
      if (!assuranceCoversExchange(assurance, dispatchAt)) return stop("COST_ASSURANCE_REQUIRED");
      if (!matchesKey(secret, review.keyPrefix)) return stop("KEY_BINDING_FAILED");
      // Exclusive marker is never removed, refunded or reclaimed, even after an error.
      let fd;
      try {
        fd = openSync(
          marker,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
          0o600,
        );
        consumed = true;
        const markerBytes = JSON.stringify({
          format: GO_PROBE_MARKER.format,
          status: "consumed",
          createdAt: new Date(dispatchAt).toISOString(),
          bodySha256: GO_PROBE_MARKER.bodySha256,
          sessionId: plan.request.headers["x-opencode-session"],
        });
        writeFileSync(fd, markerBytes);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        const directory = openSync(stateRoot, constants.O_RDONLY);
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
        markerSha256 = createHash("sha256").update(markerBytes).digest("hex");
      } catch (error) {
        if (error.code === "EEXIST") consumed = true;
        return stop(error.code === "EEXIST" ? "ALREADY_CONSUMED" : "RESERVATION_FAILED");
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
      const refusal = sendRefusal(now());
      if (refusal) return stop(refusal);
      let response;
      let authorizationRefusal;
      try {
        response = await openPinnedGoResponse({
          request: send,
          signal: exchange.signal,
          bytes,
          sessionId: plan.request.headers["x-opencode-session"],
          userAgent: plan.request.headers["user-agent"],
          async authorize(signal) {
            authorizationRefusal = sendRefusal(now());
            if (authorizationRefusal) return null;
            const fresh = await readAssurance(signal);
            const authorizedAt = now();
            authorizationRefusal = sendRefusal(authorizedAt);
            if (authorizationRefusal) return null;
            if (
              !assuranceCoversExchange(fresh, authorizedAt) ||
              fresh.evidenceRef !== assurance.evidenceRef ||
              fresh.expiresAt !== assurance.expiresAt
            ) {
              authorizationRefusal = "COST_ASSURANCE_REQUIRED";
              return null;
            }
            return secret;
          },
        });
        if (outOfTime()) return stop("REQUEST_TIMEOUT");
        if (
          response.headers["content-type"]?.split(";")[0].trim().toLowerCase() !==
          "application/json"
        )
          return stop("RESPONSE_INVALID");
        const length = response.headers["content-length"];
        if (length && (!/^\d+$/.test(length) || Number(length) > 32768))
          return stop("RESPONSE_LIMIT");
        let size = 0;
        const chunks = [];
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 32768) return stop("RESPONSE_LIMIT");
          chunks.push(chunk);
        }
        if (response.complete === false) return stop("TRANSPORT_ERROR");
        try {
          checkTime();
          const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          const normalized = result(inspectReceipt({ httpStatus: 200, body: JSON.parse(text) }));
          if (!fixture && normalized.status === "RECEIPT_SHAPE_OK")
            profileProof = bindProbeResult(
              stateRoot,
              review,
              secret,
              markerSha256,
              normalized,
            ).toString("hex");
          return normalized;
        } catch {
          return stop("RESPONSE_INVALID");
        }
      } catch (error) {
        if (outOfTime()) return stop("REQUEST_TIMEOUT");
        if (!(error instanceof GoTlsError)) return stop("TRANSPORT_ERROR");
        if (error.reason === "AUTHORIZATION_REFUSED")
          return stop(authorizationRefusal ?? "TRANSPORT_ERROR");
        return stop(error.reason);
      } finally {
        if (response && !response.readableEnded) response.destroy();
      }
    } catch {
      return stop(expired ? "REQUEST_TIMEOUT" : "PROBE_REFUSED");
    } finally {
      secret = "";
    }
  };
  let receipt;
  let lockReleaseFailed = false;
  try {
    const deadline = new Promise((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        resolve(stop("REQUEST_TIMEOUT"));
        exchange.abort();
      }, timeoutMs);
    });
    receipt = await Promise.race([execute(), deadline]);
    if (markerSha256) {
      try {
        persistGoProbeReceipt(stateRoot, markerSha256, receipt, profileProof);
      } catch {
        receipt = stop("RECEIPT_UNAVAILABLE");
      }
    }
  } finally {
    clearTimeout(timer);
    secret = "";
    try {
      lock?.release();
    } catch {
      lockReleaseFailed = true;
    }
  }
  return lockReleaseFailed ? stop("STATE_INVALID") : receipt;
}
