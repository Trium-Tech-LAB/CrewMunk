import { createHash } from "node:crypto";
import {
  GithubRepositoryIdSchema,
  GitlabRepositoryIdSchema,
  PrNumberSchema,
} from "@crewmunk/contracts";
import type { Pool } from "@crewmunk/db";
import { hashCanonical } from "@crewmunk/domain";
import { z } from "zod";

const commonReceipt = z.strictObject({
  operationId: z.uuidv4(),
  pullId: GithubRepositoryIdSchema,
  pullNumber: PrNumberSchema,
  headSha: z.string().regex(/^[0-9a-f]{40}$/),
  reviewId: GithubRepositoryIdSchema,
  authorId: GithubRepositoryIdSchema,
  body: z
    .string()
    .max(65_536)
    .refine(
      (body) => Buffer.byteLength(body) <= 65_536 && !body.includes("\0") && !/\p{Cs}/u.test(body),
    ),
});
const receiptSchema = z.discriminatedUnion("state", [
  commonReceipt.extend({ repositoryId: GithubRepositoryIdSchema, state: z.literal("COMMENTED") }),
  commonReceipt.extend({ repositoryId: GitlabRepositoryIdSchema, state: z.literal("NOTE") }),
]);
const operatorSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\p{C}]+$/u);

// The operator attests a receipt obtained with existing forge read access.
export async function reconcileDetachedPrAdvice(pool: Pool, evidence: unknown, operator: string) {
  const { body, ...receipt } = receiptSchema.parse(evidence);
  const operatorId = operatorSchema.parse(operator);
  const marker = `<!-- crewmunk-review:${receipt.operationId} -->`;
  if (!body.endsWith(marker)) throw new Error("L’identifiant de l’avis ne correspond pas au reçu.");
  const bodySha256 = createHash("sha256").update(body, "utf8").digest("hex");
  const receiptSha256 = hashCanonical({ ...receipt, bodySha256 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const {
      rows: [maintenance],
    } = await client.query<{ draining: boolean }>(
      "SELECT draining FROM execution_maintenance WHERE singleton FOR SHARE",
    );
    if (maintenance?.draining !== true)
      throw new Error("Fermer les admissions avant le rapprochement.");
    const {
      rows: [row],
    } = await client.query<{ receipt_sha256: string | null }>(
      `SELECT receipt_sha256 FROM github_pr_advice_detached
       WHERE id=$1 AND repository_id=$2 AND pull_id=$3 AND pull_number=$4
         AND head_sha=$5 AND sending_author_id=$6 AND body_sha256=$7 FOR UPDATE`,
      [
        receipt.operationId,
        receipt.repositoryId,
        receipt.pullId,
        String(receipt.pullNumber),
        receipt.headSha,
        receipt.authorId,
        bodySha256,
      ],
    );
    if (!row || (row.receipt_sha256 && row.receipt_sha256 !== receiptSha256))
      throw new Error("Le reçu ne correspond pas au témoin de publication.");
    if (row.receipt_sha256 === receiptSha256) {
      await client.query("COMMIT");
      return { result: "already_reconciled" as const };
    }
    await client.query(
      `UPDATE github_pr_advice_detached SET reconciled_at=clock_timestamp(),
         review_id=$2,receipt_sha256=$3,operator_id=$4 WHERE id=$1`,
      [receipt.operationId, receipt.reviewId, receiptSha256, operatorId],
    );
    await client.query("COMMIT");
    return { result: "reconciled" as const };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release(true);
  }
}
