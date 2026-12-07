import { writeFileSync } from "node:fs";
// Public interruption selfcheck only: no application, auth, private fixture, DB or runtime bin.
import http from "node:http";
const [port, marker] = process.argv.slice(2);
const server = http.createServer((_req, res) => res.end("PUBLIC_E3_SERVER"));
server.listen(Number(port), "127.0.0.1", () =>
  writeFileSync(marker, JSON.stringify({ pid: process.pid, port: Number(port) }), { mode: 0o600 }),
);
const close = () => server.close(() => process.exit(0));
process.on("SIGTERM", close);
process.on("SIGINT", close);
