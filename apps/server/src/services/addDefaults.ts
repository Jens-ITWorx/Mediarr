import { z } from "zod";
import { nowIso, type Db } from "@mediarr/database";

/**
 * ST019: per domain, the starting values the Add title flow pre-fills (version setup, monitoring,
 * series type, minimum availability), managed in one place in Settings. Only stored intent: the
 * add itself still runs through the normal guarded add route with every value reviewable.
 */
export const ADD_DEFAULT_DOMAINS = ["movie", "series"] as const;
export type AddDefaultDomain = (typeof ADD_DEFAULT_DOMAINS)[number];
const KEY = (domain: AddDefaultDomain) => `add.defaults.${domain}`;

export const addDefaultsBody = z
  .object({
    setupId: z.string().min(1).max(200).nullable().optional(),
    monitored: z.boolean().optional(),
    monitorMode: z
      .enum(["all", "future", "missing", "recent", "pilot", "firstSeason", "lastSeason", "none"])
      .optional(),
    seriesType: z.enum(["standard", "daily", "anime"]).optional(),
    minimumAvailability: z.enum(["announced", "in_cinemas", "released"]).optional(),
  })
  .strict();
export type AddDefaults = z.infer<typeof addDefaultsBody>;

export async function readAddDefaults(db: Db, domain: AddDefaultDomain): Promise<AddDefaults> {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", KEY(domain)).executeTakeFirst();
  if (!row) return {};
  try {
    const parsed = addDefaultsBody.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

export async function saveAddDefaults(
  db: Db,
  domain: AddDefaultDomain,
  body: AddDefaults,
  authorize: (transaction: Db) => Promise<void>
): Promise<AddDefaults> {
  // Movies have no series type / monitor mode; series have no minimum availability.
  const clean: AddDefaults =
    domain === "movie"
      ? { ...(body.setupId !== undefined ? { setupId: body.setupId } : {}), ...(body.monitored !== undefined ? { monitored: body.monitored } : {}), ...(body.minimumAvailability ? { minimumAvailability: body.minimumAvailability } : {}) }
      : { ...(body.setupId !== undefined ? { setupId: body.setupId } : {}), ...(body.monitored !== undefined ? { monitored: body.monitored } : {}), ...(body.monitorMode ? { monitorMode: body.monitorMode } : {}), ...(body.seriesType ? { seriesType: body.seriesType } : {}) };
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const text = JSON.stringify(clean);
    const now = nowIso();
    await trx
      .insertInto("app_settings")
      .values({ key: KEY(domain), value: text, updated_at: now })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: text, updated_at: now }))
      .execute();
  });
  return readAddDefaults(db, domain);
}
