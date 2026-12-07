import { createHash, randomBytes } from "node:crypto";
import type { Pool, PoolClient } from "@crewmunk/db";

// D10 review M2: a password alone never enrols a factor. The operator hands each member a
// single-use code with the account (and after reset-2fa); only a hash is stored.
// D22: valid for 7 days.
export const ENROLMENT_CODE_HOURS = 7 * 24;
export const hashEnrolmentCode = (code: string) => createHash("sha256").update(code).digest("hex");

export async function issueEnrolmentCode(db: Pool | PoolClient, userId: string) {
  const code = randomBytes(32).toString("base64url");
  const { rows } = await db.query<{ expires_at: Date }>(
    `INSERT INTO second_factor_enrolments (user_id,token_hash,expires_at)
    VALUES ($1,$2,clock_timestamp()+make_interval(hours=>$3))
    ON CONFLICT (user_id) DO UPDATE SET token_hash=excluded.token_hash,
      expires_at=excluded.expires_at, redeemed_session_id=NULL
    RETURNING expires_at`,
    [userId, hashEnrolmentCode(code), ENROLMENT_CODE_HOURS],
  );
  return { code, expiresAt: rows[0]?.expires_at };
}

/** After a self-service reset (password and factor proven) this session may enrol without a code. */
export async function authorizeEnrolment(db: Pool | PoolClient, userId: string, sessionId: string) {
  await issueEnrolmentCode(db, userId);
  await db.query("UPDATE second_factor_enrolments SET redeemed_session_id=$2 WHERE user_id=$1", [
    userId,
    sessionId,
  ]);
}

/** Operator reset: no factor, no session left, and a fresh enrolment code. */
export async function resetSecondFactor(pool: Pool, userId: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM two_factor WHERE user_id=$1", [userId]);
    await client.query('UPDATE "user" SET two_factor_enabled=false WHERE id=$1', [userId]);
    await client.query("DELETE FROM session WHERE user_id=$1", [userId]);
    const issued = await issueEnrolmentCode(client, userId);
    await client.query("COMMIT");
    return issued;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}
