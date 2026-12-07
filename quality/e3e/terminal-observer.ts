import { randomUUID } from "node:crypto";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "../e3/context.mjs";
// QA observer for this browser's disposable database. It never changes application state.
export async function terminalObserver() {
  const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
  if (!context.stateRoot.includes("crewmunk-e3-recipe-"))
    throw new Error("Observation réservée à la DB jetable possédée.");
  const { pool } = createDatabase(context.databaseUrl);
  const client = await pool.connect();
  const name = `e3_browser_${randomUUID().replaceAll("-", "")}`;
  const seen = new Map<string, string>();
  const listeners = new Set<(id: string) => void>();
  await client.query(
    `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.state IN ('simulated','failed','cancelled','uncertain') THEN PERFORM pg_notify('${name}',json_build_object('id',NEW.id,'state',NEW.state)::text); END IF; RETURN NEW; END $$; CREATE TRIGGER ${name} AFTER INSERT OR UPDATE OF state ON workflow_runs FOR EACH ROW EXECUTE FUNCTION ${name}(); LISTEN ${name}`,
  );
  client.on("notification", (notice) => {
    if (notice.channel !== name || !notice.payload) return;
    const item = JSON.parse(notice.payload);
    seen.set(item.id, item.state);
    for (const listener of listeners) listener(item.id);
  });
  return {
    committed(id: string): Promise<string> {
      if (seen.has(id)) return Promise.resolve(seen.get(id) as string);
      return new Promise((resolve, reject) => {
        const finish = (found: string) => {
          if (found !== id) return;
          clearTimeout(timer);
          listeners.delete(finish);
          resolve(seen.get(id) as string);
        };
        const timer = setTimeout(() => {
          listeners.delete(finish);
          reject(new Error("Transition terminale committée non observée dans la borne QA."));
        }, 25000);
        listeners.add(finish);
      });
    },
    async close() {
      await client.query(
        `UNLISTEN ${name}; DROP TRIGGER ${name} ON workflow_runs; DROP FUNCTION ${name}()`,
      );
      client.release();
      await pool.end();
    },
  };
}
