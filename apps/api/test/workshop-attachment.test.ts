import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { expect, it } from "vitest";
import { AccessControl } from "../src/access.js";
import type { ApplicationServices } from "../src/services.js";
import { FileArtifactStore } from "../src/workshop/artifacts.js";
import { registerDataRoutes } from "../src/workshop/data.js";

it.each(["insert", "final-check", "commit"] as const)(
  "conserve la pièce E2 si la transaction a pu être enregistrée (%s)",
  async (fault) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "crewmunk-upload-"));
    const app = Fastify();
    const store = new FileArtifactStore(root);
    const projectId = randomUUID();
    const conversationId = randomUUID();
    const webOrigin = "http://127.0.0.1:4173";
    const bytes = Buffer.from("Pièce jointe de recette.\n");
    const commands: string[] = [];
    let checkedSession = 0;
    let committed = false;
    let attachment: { id: string; sha256: string; byte_length: number } | undefined;

    try {
      await store.init();
      const client = {
        async query(sql: string, params: string[] = []) {
          if (sql === "BEGIN ISOLATION LEVEL READ COMMITTED" || sql === "ROLLBACK") {
            commands.push(sql);
            return { rows: [] };
          }
          if (sql === "COMMIT") {
            commands.push(sql);
            committed = true;
            throw new Error("Acquittement COMMIT synthétique perdu");
          }
          if (sql.startsWith("SELECT id FROM projects")) return { rows: [{ id: projectId }] };
          if (sql.includes("FROM session")) {
            checkedSession++;
            return { rowCount: fault === "final-check" && checkedSession === 2 ? 0 : 1 };
          }
          // COLLAB19: the restore clearance (not a restored copy) rides on the project read.
          if (sql.includes("FROM projects p"))
            return {
              rows: [
                {
                  restore_quarantined: false,
                  restore_pending: false,
                  id: projectId,
                  name: "Recette",
                  organization_id: randomUUID(),
                  organization_name: "Organisation",
                  capabilities: ["project.read", "project.use_workshop"],
                },
              ],
            };
          // ...and is the gate's own query.
          if (sql.includes("restore_quarantined()"))
            return { rows: [{ restore_quarantined: false, restore_pending: false }] };
          if (sql.includes("FROM workshop_conversations"))
            return { rows: [{ id: conversationId }] };
          if (sql.startsWith("SELECT count")) return { rows: [{ n: 0, bytes: 0 }] };
          if (!sql.startsWith("INSERT INTO workshop_attachments"))
            throw new Error("Requête SQL inattendue.");
          if (fault === "insert") throw new Error("Échec INSERT synthétique");
          attachment = { id: params[0], byte_length: Number(params[4]), sha256: params[5] };
          return {
            rows: [
              {
                ...attachment,
                name: params[2],
                media_type: params[3],
                created_at: new Date(),
              },
            ],
          };
        },
        release() {},
      };
      const pool = { connect: async () => client, query: client.query };
      const auth = {
        api: { getSession: async () => ({ user: { id: "a" }, session: { id: "s" } }) },
      };
      const args = [pool, auth, { webOrigin }] as unknown as ConstructorParameters<
        typeof AccessControl
      >;
      registerDataRoutes(app, { access: new AccessControl(...args) } as ApplicationServices, store);
      const response = await app.inject({
        method: "POST",
        url: `/api/e2/projects/${projectId}/conversations/${conversationId}/attachments`,
        headers: { origin: webOrigin, "x-crewmunk-csrf": "1" },
        payload: { name: "recette.txt", mediaType: "text/plain", base64: bytes.toString("base64") },
      });

      expect(response.statusCode).toBe(500);
      expect(committed).toBe(fault === "commit");
      expect(commands).toEqual(
        fault === "commit"
          ? ["BEGIN ISOLATION LEVEL READ COMMITTED", "COMMIT", "ROLLBACK"]
          : ["BEGIN ISOLATION LEVEL READ COMMITTED", "ROLLBACK"],
      );
      if (fault === "commit") {
        expect(attachment).toBeDefined();
        if (!attachment) return;
        expect(await store.ownedIds()).toEqual([attachment.id]);
        expect(
          await store.readVerified(attachment.id, attachment.sha256, attachment.byte_length),
        ).toEqual(bytes);
      } else {
        expect(await store.ownedIds()).toEqual([]);
      }
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
