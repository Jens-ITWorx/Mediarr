import type { Db } from "@mediarr/database";
import { parseIgdbGameInfo } from "./igdb.js";

/** Current reviewed provider identity, not filename similarity or a raw URL from metadata. */
export async function gameScreenshotSources(db: Db, gameId: string): Promise<string[]> {
  const aliases = await db.selectFrom("external_aliases").select(["identity_id", "value", "verified_at"])
    .where("identity_id", "=", gameId).where("provider", "=", "igdb").where("namespace", "=", "game").execute();
  if (aliases.length !== 1 || !aliases[0]!.verified_at || !/^[1-9]\d*$/u.test(aliases[0]!.value)) return [];
  const alias = aliases[0]!;
  const conflicting = await db.selectFrom("external_aliases").select("id").where("provider", "=", "igdb").where("namespace", "=", "game")
    .where("value", "=", alias.value).where("identity_id", "!=", gameId).executeTakeFirst();
  if (conflicting) return [];
  const fields = await db.selectFrom("metadata_fields").select("value").where("identity_id", "=", gameId).where("field", "=", "igdbInfo")
    .where("source_provider", "=", "igdb").where("source_id", "=", alias.value).where("stale", "=", 0).limit(2).execute();
  if (fields.length !== 1 || fields[0]!.value.length > 32768) return [];
  return [...new Set(parseIgdbGameInfo(fields[0]!.value)?.screenshotImageIds ?? [])];
}
