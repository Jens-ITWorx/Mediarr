import type { Db } from "@mediarr/database";

/**
 * FE057 — "silence alarm": followed episodes aired, yet nothing was imported for days. A chain
 * that broke quietly (indexers down, client gone, a path nobody can reach) surfaces within a day
 * instead of after a week. Read-only evidence for the Health Coach; it never searches or imports.
 */
export const SILENCE_DAYS = 3;
/** aired episodes get this long to arrive before their absence counts */
export const SILENCE_GRACE_HOURS = 24;
export const SILENCE_MIN_EPISODES = 2;

export interface ImportSilence {
  /** monitored episodes that aired in the window and still have no present file */
  missingAired: number;
  sample: string[];
  lastEpisodeImportAt: string | null;
  likelyCause: string;
  windowDays: number;
}

const DAY_MS = 86_400_000;

export async function detectImportSilence(db: Db, now = new Date()): Promise<ImportSilence | null> {
  const windowStart = new Date(now.getTime() - SILENCE_DAYS * DAY_MS);
  const airedBefore = new Date(now.getTime() - SILENCE_GRACE_HOURS * 3_600_000);
  // a library episode file that arrived in the window means the chain still delivers
  const recent = await db
    .selectFrom("episode_file_mappings as m")
    .innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select((eb) => eb.fn.max("f.discovered_at").as("last"))
    .executeTakeFirst();
  const lastEpisodeImportAt = (recent?.last as string | null | undefined) ?? null;
  if (lastEpisodeImportAt && lastEpisodeImportAt >= windowStart.toISOString()) return null;

  const missing = await db
    .selectFrom("episodes as e")
    .innerJoin("series as s", "s.identity_id", "e.series_identity_id")
    .select(["s.title", "e.season_number", "e.episode_number"])
    .where("s.monitored", "=", 1)
    .where("e.monitored", "=", 1)
    .where("e.season_number", ">", 0)
    .where("e.air_date", "is not", null)
    .where("e.air_date", ">=", windowStart.toISOString().slice(0, 10))
    .where("e.air_date", "<=", airedBefore.toISOString())
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom("episode_file_mappings as pm")
            .innerJoin("file_assets as pf", "pf.id", "pm.file_asset_id")
            .select("pm.file_asset_id")
            .whereRef("pm.episode_identity_id", "=", "e.identity_id")
            .where("pf.missing_since", "is", null)
        )
      )
    )
    .orderBy("e.air_date", "desc")
    .limit(200)
    .execute();
  if (missing.length < SILENCE_MIN_EPISODES) return null;
  return {
    missingAired: missing.length,
    sample: missing
      .slice(0, 5)
      .map(
        (row) =>
          `${row.title} S${String(row.season_number).padStart(2, "0")}E${String(row.episode_number).padStart(2, "0")}`
      ),
    lastEpisodeImportAt,
    likelyCause: await likelyCause(db, now),
    windowDays: SILENCE_DAYS,
  };
}

/** The most probable broken link, checked from the start of the chain. */
async function likelyCause(db: Db, now: Date): Promise<string> {
  const indexers = await db
    .selectFrom("indexers")
    .select("id")
    .where("enabled", "=", 1)
    .execute()
    .catch(() => []);
  if (indexers.length === 0) return "no indexer is enabled, so nothing can be found";
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const searches = await db
    .selectFrom("indexer_events")
    .select(["ok"])
    .where("kind", "=", "search")
    .where("occurred_at", ">=", since)
    .where(
      "indexer_id",
      "in",
      indexers.map((row) => row.id)
    )
    .execute()
    .catch(() => []);
  if (searches.length > 0 && searches.every((row) => row.ok === 0))
    return "every indexer search in the last day failed";
  const clients = await db
    .selectFrom("download_clients")
    .select("id")
    .where("enabled", "=", 1)
    .execute()
    .catch(() => []);
  if (clients.length === 0) return "no download client is enabled, so nothing can be grabbed";
  if (searches.length === 0) return "no searches ran in the last day: check the job schedule and Observe mode";
  return "searches ran but nothing was grabbed or imported: check Activity for stalled or blocked downloads";
}
