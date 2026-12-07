// Test-only preload for solo-postgres.test.ts: the listed probes for a free port (a listen on
// port 0, then address()) answer CREWMUNK_TEST_BUSY_PORT, as when another program takes the port
// first. CREWMUNK_TEST_COLLIDE lists the probe numbers, from 1, comma-separated.
import net from "node:net";

const busy = Number(process.env.CREWMUNK_TEST_BUSY_PORT);
const probes = new Set((process.env.CREWMUNK_TEST_COLLIDE ?? "").split(",").map(Number));
const { listen, address } = net.Server.prototype;
let count = 0;
const probing = new WeakSet();
const counted = new WeakSet();
net.Server.prototype.listen = function (...args) {
  if (args[0]?.port === 0) probing.add(this);
  return listen.apply(this, args);
};
net.Server.prototype.address = function () {
  const real = address.call(this);
  if (!probing.has(this) || counted.has(this)) return real;
  counted.add(this);
  count += 1;
  return probes.has(count) ? { ...real, port: busy } : real;
};
