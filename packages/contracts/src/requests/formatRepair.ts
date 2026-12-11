/** Shared structural request validation; domain authority remains in server services. */
import { z } from "zod";

export const requestSchema = z.object({
  formatId: z.string().min(1).max(200),
  sourceApp: z.enum(["radarr", "sonarr", "aonarr"]),
  donorFormat: z.record(z.string(), z.unknown()),
});

export const postMigrationFormatsRepairApplyBodySchema_9006 = z.literal(true);

export const postMigrationFormatsRepairApplyBodySchema = z.string().regex(/^[a-f0-9]{64}$/);
