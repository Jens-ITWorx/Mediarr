import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { MOVIE_SEARCH_WINDOW_KEY, parseMovieSearchWindowPolicy } from "@mediarr/domain";
import { nowIso, type Db } from "@mediarr/database";

const policySchema = z.object({ daysBeforeDigitalRelease: z.number().int().min(0).max(90), region: z.string().regex(/^[A-Z]{2}$/) }).strict();
export const movieSearchWindowBody = policySchema.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const revision = (raw: string | undefined) => createHash("sha256").update(raw ?? "unconfigured").digest("hex");
export async function readMovieSearchWindow(db: Db) {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", MOVIE_SEARCH_WINDOW_KEY).executeTakeFirst();
  return { ...parseMovieSearchWindowPolicy(row?.value), revision: revision(row?.value), source: "global-movie-policy" as const,
    scope: "additional-regional-digital-window" as const };
}
export async function saveMovieSearchWindow(db: Db, input: z.infer<typeof movieSearchWindowBody>, authorize: (trx: Db) => Promise<void>) {
  const { expectedRevision, ...policy } = movieSearchWindowBody.parse(input);
  return db.transaction().execute(async trx => {
    await authorize(trx);
    const row = await trx.selectFrom("app_settings").select("value").where("key", "=", MOVIE_SEARCH_WINDOW_KEY).executeTakeFirst();
    const changed = () => new AppError(ErrorCode.CONFLICT, "Movie search policy changed; refresh before saving.", 409);
    if (revision(row?.value) !== expectedRevision) throw changed();
    const value = JSON.stringify(policy), updated_at = nowIso();
    if (row) {
      const updated = await trx.updateTable("app_settings").set({ value, updated_at }).where("key", "=", MOVIE_SEARCH_WINDOW_KEY).where("value", "=", row.value).executeTakeFirst();
      if (updated.numUpdatedRows !== 1n) throw changed();
    } else {
      const inserted = await trx.insertInto("app_settings").values({ key: MOVIE_SEARCH_WINDOW_KEY, value, updated_at }).onConflict(c => c.column("key").doNothing()).returning("key").executeTakeFirst();
      if (!inserted) throw changed();
    }
    return { ok: true as const };
  });
}
