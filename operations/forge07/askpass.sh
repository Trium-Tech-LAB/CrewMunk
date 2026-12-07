#!/bin/sh
exec "$FORGE07_NODE" --input-type=commonjs - "$1" <<'NODE'
const fs = require("node:fs");
try {
  const remote = new URL(process.env.FORGE07_REMOTE_URL);
  if (remote.origin !== "https://gitlab.com" || remote.username || remote.password ||
      remote.search || remote.hash) process.exit(1);
  const descriptor = fs.openSync(process.env.FORGE07_CREDENTIAL_FILE, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  const info = fs.fstatSync(descriptor);
  if (!info.isFile() || ![0, process.getuid()].includes(info.uid) || (info.mode & 0o027) ||
      info.size < 1 || info.size > 8192) process.exit(1);
  const {username,token} = JSON.parse(fs.readFileSync(descriptor,"utf8"));
  fs.closeSync(descriptor);
  if (typeof username !== "string" || !/^[A-Za-z0-9_.+-]{1,128}$/.test(username) ||
      typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token)) process.exit(1);
  const prompt = process.argv[2];
  if (prompt === `Username for '${remote.href}': `) process.stdout.write(username + "\n");
  else {
    remote.username = username;
    const literal = `Password for '${remote.href}': `;
    remote.username = encodeURIComponent(username);
    if (prompt !== literal && prompt !== `Password for '${remote.href}': `) process.exit(1);
    process.stdout.write(token + "\n");
  }
} catch { process.exit(1); }
NODE
