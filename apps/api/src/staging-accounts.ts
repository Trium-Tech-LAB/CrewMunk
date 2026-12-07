import { randomBytes } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
import { text } from "node:stream/consumers";
import { createDatabase } from "@crewmunk/db";
import { z } from "zod";
import { createRuntimeAuth, runtimeConfigFromEnvironment } from "./auth.js";
import { issueEnrolmentCode, resetSecondFactor } from "./second-factor.js";
import { SOLO_OWNER_EMAIL } from "./solo.js";

// Operator command for individual staging accounts. It uses the runtime auth instance, so
// `disableSignUp` stays true and passwords are hashed exactly as sign-in verifies them.
class Refusal extends Error {}

const usage =
  "Usage: pnpm staging:accounts create <email> <name> [--password-stdin] | list | revoke <email> | reset-2fa <email> | claim-owner [--password-stdin]";
const [command, ...args] = process.argv.slice(2);

function parseEmail(value: string | undefined) {
  const email = z.email().safeParse(value?.toLowerCase());
  if (!email.success) throw new Refusal("Invalid email address.");
  return email.data;
}

let tty: number | undefined;
try {
  const create = command === "create";
  // D17: a password for the implicit solo owner, once the instance is a team one.
  const claim = command === "claim-owner";
  if (
    !(create && (args.length === 2 || (args.length === 3 && args[2] === "--password-stdin"))) &&
    !(claim && (args.length === 0 || (args.length === 1 && args[0] === "--password-stdin"))) &&
    !(command === "list" && args.length === 0) &&
    !((command === "revoke" || command === "reset-2fa") && args.length === 1)
  )
    throw new Refusal(usage);
  const email = command === "list" ? "" : claim ? SOLO_OWNER_EMAIL : parseEmail(args[0]);
  const name = args[1]?.trim() ?? "";
  if (create && (!name || name.length > 200)) throw new Refusal("Name must be 1-200 characters.");
  let password: string | undefined;
  if ((create && args[2]) || (claim && args[0]))
    password = (await text(process.stdin)).replace(/\r?\n$/, "");
  else if (create || claim) {
    try {
      tty = openSync("/dev/tty", "w");
    } catch {
      throw new Refusal("No operator terminal: pipe a password with --password-stdin.");
    }
    password = randomBytes(24).toString("base64url");
  }

  const webTransport = process.env.CREWMUNK_WEB_TRANSPORT;
  if (webTransport !== undefined && webTransport !== "tls-proxy") throw new Error();
  const config = runtimeConfigFromEnvironment(process.env, webTransport);
  const { pool, db } = createDatabase(config.databaseUrl, webTransport === "tls-proxy");
  try {
    const auth = await createRuntimeAuth(db, config).$context;
    // D10 (M2): the member needs this code, with the password, to enrol a TOTP factor once.
    const handOver = ({ code, expiresAt }: { code: string; expiresAt?: Date }) => {
      const line = `Enrolment code for ${email} (single use, expires ${expiresAt?.toISOString()}): ${code}\n`;
      if (tty !== undefined) writeSync(tty, line);
      else process.stdout.write(line);
    };
    if (command === "list") {
      const rows = await pool.query(
        `SELECT u.id, u.email, u.name,
          EXISTS (SELECT 1 FROM account a WHERE a.user_id=u.id AND a.provider_id='credential') AS active,
          (SELECT count(*)::int FROM session s WHERE s.user_id=u.id AND s.expires_at>now()) AS sessions
        FROM "user" u ORDER BY u.created_at, u.email`,
      );
      console.log("status\temail\tname\tid\tactive_sessions");
      for (const row of rows.rows)
        console.log(
          `${row.active ? "active" : "revoked"}\t${row.email}\t${row.name}\t${row.id}\t${row.sessions}`,
        );
    } else {
      const existing = await auth.internalAdapter.findUserByEmail(email);
      const { minPasswordLength, maxPasswordLength } = auth.password.config;
      if (
        password !== undefined &&
        (password.length < minPasswordLength || password.length > maxPasswordLength)
      )
        throw new Refusal(`Password must be ${minPasswordLength}-${maxPasswordLength} characters.`);
      if (claim && password !== undefined) {
        // Refused while solo: solo has no sign-in, and its owner decides alone (D17).
        const team = await pool.query("SELECT 1 FROM instance_mode WHERE mode='team'");
        if (!team.rowCount)
          throw new Refusal("claim-owner needs an instance switched to team mode (solo:to-team).");
        if (!existing) throw new Refusal("No implicit solo owner on this instance.");
        const hash = await auth.password.hash(password);
        const client = await pool.connect();
        try {
          await client.query("BEGIN");
          // A second claim waits on the owner's row until this one commits, then sees its
          // account. NO KEY: the account insert (another connection) still passes its FK check.
          await client.query('SELECT 1 FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [
            existing.user.id,
          ]);
          const credential = await client.query(
            "SELECT 1 FROM account WHERE user_id=$1 AND provider_id='credential'",
            [existing.user.id],
          );
          if (credential.rowCount) throw new Refusal("The owner already has a sign-in.");
          await auth.internalAdapter.linkAccount({
            userId: existing.user.id,
            providerId: "credential",
            accountId: existing.user.id,
            password: hash,
          });
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK").catch(() => {});
          throw error;
        } finally {
          client.release();
        }
        if (tty !== undefined) writeSync(tty, `Password for ${email} (shown once): ${password}\n`);
        handOver(await issueEnrolmentCode(pool, existing.user.id));
        console.log(`Gave ${email} (${existing.user.id}) a sign-in.`);
      } else if (command === "create" && password !== undefined) {
        // D17: a solo instance has one implicit owner and no team account until it is switched.
        const solo = await pool.query("SELECT 1 FROM instance_mode WHERE mode='solo'");
        if (solo.rowCount)
          throw new Refusal("This instance is still solo: switch it first (solo:to-team).");
        // A revoked account keeps its row (audit references restrict deletion), so it also refuses.
        if (existing) throw new Refusal("An account already exists for this email.");
        const hash = await auth.password.hash(password);
        const user = await auth.internalAdapter.createUser(
          { email, name, emailVerified: false },
          { method: "email-password" },
        );
        try {
          await auth.internalAdapter.linkAccount({
            userId: user.id,
            providerId: "credential",
            accountId: user.id,
            password: hash,
          });
        } catch (error) {
          await auth.internalAdapter.deleteUser(user.id);
          throw error;
        }
        if (tty !== undefined) writeSync(tty, `Password for ${email} (shown once): ${password}\n`);
        handOver(await issueEnrolmentCode(pool, user.id));
        console.log(`Created ${email} (${user.id}).`);
      } else if (command === "reset-2fa") {
        if (!existing) throw new Refusal("No account for this email.");
        handOver(await resetSecondFactor(pool, existing.user.id));
        console.log(`Reset two-step verification for ${email}: factor removed and sessions ended.`);
      } else {
        if (!existing) throw new Refusal("No account for this email.");
        // Remove the credential first so no new session can start, then end the open ones.
        await auth.internalAdapter.deleteAccounts(existing.user.id);
        await auth.internalAdapter.deleteUserSessions(existing.user.id);
        console.log(`Revoked ${email}: sign-in removed and sessions ended.`);
      }
    }
  } finally {
    await pool.end();
  }
} catch (error) {
  console.error(error instanceof Refusal ? error.message : "Staging account command refused.");
  process.exitCode = 1;
} finally {
  if (tty !== undefined) closeSync(tty);
}
