// F2(b), code side: the pilot stack's Pi opt-in. The stack, not the launcher, computes the Pi
// profile from its checkout; the owner sets the Pi project's own cap at run time, EUR 2.50 at
// most. Inputs only: provisioning on PostgreSQL is pi-go-stack-local.mjs's.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readPilotStackInputs } from "../e4/go-pilot-stack.mjs";
import { piGoProfile } from "./pi-go-host.mjs";

const base = {
  CREWMUNK_E4_PILOT_GIT_BASE_SHA: "b".repeat(40),
  CREWMUNK_E4_PILOT_SOCKET: "/private/tmp/host/worker.sock",
};

test("the E4 pilot stays the stack's default run mode, on the launcher's profile", () => {
  const inputs = readPilotStackInputs({
    ...base,
    CREWMUNK_E4_PILOT_PROFILE_SHA256: "a".repeat(64),
  });
  assert.equal(inputs.mode, "e4-go-pilot");
  assert.equal(inputs.profileSha256, "a".repeat(64));
  assert.equal(inputs.piCapCents, undefined);
});

test("the Pi opt-in names the Pi mode, pins the checkout's Pi profile and takes the owner's cap", () => {
  for (const cents of ["25", "120", "250"]) {
    const inputs = readPilotStackInputs({ ...base, CREWMUNK_E4_PILOT_PI_CAP_CENTS: cents });
    assert.equal(inputs.mode, "pi-go-qualification");
    assert.equal(inputs.piCapCents, Number(cents));
    assert.equal(inputs.profileSha256, piGoProfile().sha256);
  }
});

test("the Pi opt-in refuses a cap above EUR 2.50, below one call, or not in whole cents", () => {
  for (const cents of ["251", "450", "24", "0", "-1", "2.5", "1e2", " 250", "0250", ""])
    assert.throws(
      () => readPilotStackInputs({ ...base, CREWMUNK_E4_PILOT_PI_CAP_CENTS: cents }),
      /E4 pilot stack inputs invalid/,
      `cap ${JSON.stringify(cents)}`,
    );
});

test("the E4 pilot refuses the Pi profile: a Pi run is never admitted as an E4 one", () => {
  assert.throws(
    () => readPilotStackInputs({ ...base, CREWMUNK_E4_PILOT_PROFILE_SHA256: piGoProfile().sha256 }),
    /E4 pilot stack inputs invalid/,
  );
});

test("the Pi opt-in refuses a profile digest handed to it: the stack computes it", () => {
  assert.throws(
    () =>
      readPilotStackInputs({
        ...base,
        CREWMUNK_E4_PILOT_PI_CAP_CENTS: "250",
        CREWMUNK_E4_PILOT_PROFILE_SHA256: piGoProfile().sha256,
      }),
    /E4 pilot stack inputs invalid/,
  );
});
