import assert from "node:assert/strict";
import {
  createOpenCodeV2Control,
  newOpenCodeSessionId,
} from "../../../packages/executors/dist/index.js";

const id = newOpenCodeSessionId();
const control = createOpenCodeV2Control({
  origin: process.env.CREWMUNK_CONTROL_RECIPE_ORIGIN,
  password: process.env.CREWMUNK_CONTROL_RECIPE_PASSWORD,
});
const present = { outcome: "present", session: { id, directory: "/state/work" } };
assert.deepEqual(await control.readSession(id), { outcome: "missing" });
assert.deepEqual(await control.createSession({ id, title: "Crewmunk transport witness" }), {
  outcome: "unknown",
  reason: "transport",
});
assert.deepEqual(await control.readSession(id), present);
assert.deepEqual(await control.interruptSession(id), { outcome: "observed", interrupted: false });
console.log(
  JSON.stringify({
    notFoundBeforeCreate: true,
    lostCreateResponseClassifiedUnknown: true,
    knownSessionFoundAfterRestart: true,
    idleInterrupt: false,
    promptRequests: 0,
    modelCalls: 0,
  }),
);
