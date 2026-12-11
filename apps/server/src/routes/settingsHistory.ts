import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { Db } from "@mediarr/database";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { requireAdmin } from "../plugins/auth.js";
import { listSettingsChanges, parseSettingsChangeCursor } from "../services/settingsChangeLog.js";
import { readSettingsDeviations } from "../services/settingsDeviations.js";

const querySchema = z
  .object({
    area: z
      .string()
      .regex(/^[a-z-]{1,40}$/)
      .optional(),
    cursor: z.string().max(400).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

/** ST003: who changed which settings area when. Admin-only, newest first, field names only. */
export function registerSettingsHistoryRoutes(app: FastifyInstance, db: Db): void {
  // ST007/ST008: settings that differ from the shipped default, per covered section (read-only)
  app.get("/settings/deviations", { schema: { tags: ["settings"] } }, async (req) => {
    requireAdmin(req);
    return readSettingsDeviations(db);
  });

  app.get("/settings/history", { schema: { querystring: querySchema, tags: ["settings"] } }, async (req) => {
    requireAdmin(req);
    const query = req.query as z.infer<typeof querySchema>;
    let cursor: { at: string; id: string } | null;
    try {
      cursor = parseSettingsChangeCursor(query.cursor);
    } catch {
      throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid settings history cursor", 400);
    }
    return listSettingsChanges(db, {
      ...(query.area ? { area: query.area } : {}),
      cursor,
      limit: query.limit,
    });
  });
}
