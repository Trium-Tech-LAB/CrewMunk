import { randomUUID } from "node:crypto";
import { workflowBoss } from "../../packages/domain/dist/index.js";
/** Tests only the correlated PostgreSQL INSERT/UPDATE instrumentation, not recovery. */
export async function calibrateQueueObserver(pool) {
  const boss = workflowBoss(pool);
  const name = `e3-qa-observer-${randomUUID()}`;
  const id = randomUUID();
  const client = await pool.connect();
  let created = false;
  let installed = false;
  let timer;
  try {
    // The custom pool adapter supports these SQL operations without start(), so no competing
    // supervision timer can move the recovery scenario's monitoring deadline.
    await boss.createQueue(name, { retryLimit: 0, expireInSeconds: 30, deleteAfterSeconds: 0 });
    created = true;
    await client.query(
      `CREATE FUNCTION e3_qa_observer_calibration() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id='${id}'::uuid AND NEW.state='failed' THEN PERFORM pg_notify('e3_qa_observer_calibration',NEW.id::text); END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_observer_calibration AFTER INSERT OR UPDATE OF state ON crewmunk_e3_jobs.job_common FOR EACH ROW EXECUTE FUNCTION e3_qa_observer_calibration(); LISTEN e3_qa_observer_calibration`,
    );
    installed = true;
    const signal = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Observateur SQL QA non calibré.")), 3000);
      client.on("notification", (m) => {
        if (m.channel === "e3_qa_observer_calibration" && m.payload === id) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    if ((await boss.send(name, {}, { id, retryLimit: 0 })) !== id)
      throw new Error("Job de calibration absent.");
    const jobs = await boss.fetch(name, { batchSize: 1 });
    if (jobs.length !== 1 || jobs[0].id !== id) throw new Error("Claim de calibration absent.");
    await boss.fail(name, id);
    await signal;
    if ((await boss.getJobById(name, id))?.state !== "failed")
      throw new Error("État de calibration incohérent.");
    return { signalObserved: true };
  } finally {
    clearTimeout(timer);
    if (installed)
      await client.query(
        "UNLISTEN *; DROP TRIGGER e3_qa_observer_calibration ON crewmunk_e3_jobs.job_common; DROP FUNCTION e3_qa_observer_calibration()",
      );
    client.release();
    if (created) await boss.deleteQueue(name);
  }
}
