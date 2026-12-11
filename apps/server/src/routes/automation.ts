import { nowIso, type Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import { freshPrivacyScope } from "../services/adultScope.js";
import { currentAdminDatabaseWrite } from "../services/currentAdminDatabaseWrite.js";
import {
  createNewItemRule,
  deleteNewItemRule,
  listNewItemRules,
  newItemRuleDefinitionSchema,
  parseRuleDefinition,
  previewNewItemRule,
  updateNewItemRule,
} from "../services/newItemRules.js";
import type { Runtime } from "../services/runtime.js";
import {
  donorRedownloadFailed,
  readRedownloadFailed,
  REDOWNLOAD_FAILED_SETTING,
  STALL_AUTO_REPLACE_SETTING,
  stallAutoReplaceEnabled,
} from "../services/stalledDownloadReplace.js";

/**
 * Automation settings: FE069 (replace a stalled download automatically, opt-in) and FE009 (if-then
 * rules for new items, default none). Reads are open to administrators; every write goes through
 * the effect guard (Observe refuses it centrally) and the current-administrator write authority.
 */
export function registerAutomationRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  app.get("/automation/settings", { schema: { tags: ["automation"] } }, async (req) => {
    requireAdmin(req);
    return {
      stalledAutoReplace: await stallAutoReplaceEnabled(db),
      // the poller's fixed stall rule: three 10-minute windows without progress while downloading
      stallRule: { windowMinutes: 10, strikes: 3 },
      // Radarr/Sonarr "Redownload failed", per library, with each donor's own choice to adopt
      redownloadFailed: { ...(await readRedownloadFailed(db)), donors: await donorRedownloadFailed(db) },
    };
  });

  app.put(
    "/automation/settings",
    {
      schema: {
        body: z
          .object({
            stalledAutoReplace: z.boolean().optional(),
            redownloadFailed: z.object({ movie: z.boolean(), series: z.boolean() }).strict().optional(),
          })
          .strict()
          .refine((body) => body.stalledAutoReplace !== undefined || body.redownloadFailed !== undefined),
        tags: ["automation"],
      },
    },
    async (req) => {
      const body = req.body as { stalledAutoReplace?: boolean; redownloadFailed?: { movie: boolean; series: boolean } };
      const authorize = currentAdminDatabaseWrite(req, runtime, "automation.settings");
      const writes: [string, string][] = [
        ...(body.stalledAutoReplace === undefined
          ? []
          : [[STALL_AUTO_REPLACE_SETTING, body.stalledAutoReplace ? "1" : "0"] as [string, string]]),
        ...(body.redownloadFailed === undefined
          ? []
          : [[REDOWNLOAD_FAILED_SETTING, JSON.stringify({ movie: body.redownloadFailed.movie, series: body.redownloadFailed.series })] as [string, string]]),
      ];
      await db.transaction().execute(async (trx) => {
        await authorize(trx);
        for (const [key, value] of writes)
          await trx
            .insertInto("app_settings")
            .values({ key, value, updated_at: nowIso() })
            .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: nowIso() }))
            .execute();
      });
      return {
        stalledAutoReplace: await stallAutoReplaceEnabled(db),
        redownloadFailed: await readRedownloadFailed(db),
      };
    }
  );

  app.get("/automation/new-item-rules", { schema: { tags: ["automation"] } }, async (req) => {
    requireAdmin(req);
    return listNewItemRules(db);
  });

  /** Read-only: which recently added items a (draft) rule would have matched. */
  app.get(
    "/automation/new-item-rules/preview",
    { schema: { querystring: z.object({ rule: z.string().min(2).max(4000) }).strict(), tags: ["automation"] } },
    async (req) => {
      requireAdmin(req);
      let raw: unknown;
      try {
        raw = JSON.parse((req.query as { rule: string }).rule);
      } catch {
        raw = null;
      }
      const rule = parseRuleDefinition(raw);
      return previewNewItemRule(db, rule, (await freshPrivacyScope(req, db)).adult);
    }
  );

  const body = z
    .object({
      name: z.string().trim().min(1).max(120),
      enabled: z.boolean(),
      definition: newItemRuleDefinitionSchema,
    })
    .strict();
  type Body = z.infer<typeof body>;
  const params = z.object({ id: z.string().uuid() }).strict();

  app.post("/automation/new-item-rules", { schema: { body, tags: ["automation"] } }, async (req, reply) => {
    const input = req.body as Body;
    const authorize = currentAdminDatabaseWrite(req, runtime, "automation.new-item-rules");
    const created = await db.transaction().execute(async (trx) => {
      await authorize(trx);
      return createNewItemRule(trx, input);
    });
    reply.code(201);
    return created;
  });

  app.put("/automation/new-item-rules/:id", { schema: { params, body, tags: ["automation"] } }, async (req) => {
    const { id } = req.params as { id: string };
    const input = req.body as Body;
    const authorize = currentAdminDatabaseWrite(req, runtime, "automation.new-item-rules");
    return db.transaction().execute(async (trx) => {
      await authorize(trx);
      return updateNewItemRule(trx, id, input);
    });
  });

  app.delete("/automation/new-item-rules/:id", { schema: { params, tags: ["automation"] } }, async (req) => {
    const { id } = req.params as { id: string };
    const authorize = currentAdminDatabaseWrite(req, runtime, "automation.new-item-rules");
    return db.transaction().execute(async (trx) => {
      await authorize(trx);
      return deleteNewItemRule(trx, id);
    });
  });
}
