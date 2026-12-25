import { nowIso, type Db } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";

/**
 * Scene numbering (master TODO 272) from TheXEM (thexem.info), the mapping service the *arr tools
 * use. For each anime series with a TVDB id, TheXEM maps TVDB season/episode/absolute numbers to the
 * scene's; the mapping is stored per episode and release decisions accept a release numbered
 * either way. Keyless, read-only, one request per series per day.
 */
const ENDPOINT = "https://thexem.info";
const BATCH = 20;
const REFRESH_HOURS = 24;

interface XemNumbering {
  season?: number | undefined;
  episode?: number | undefined;
  absolute?: number | undefined;
}
export interface XemEntry {
  tvdb: XemNumbering;
  scene: XemNumbering;
}

export async function fetchXemMappings(
  http: HttpRequester,
  tvdbId: string,
  endpoint = ENDPOINT
): Promise<XemEntry[]> {
  if (!/^\d{1,10}$/.test(tvdbId)) throw new Error("Invalid TVDB id");
  const res = await http.request(`${endpoint}/map/all?id=${tvdbId}&origin=tvdb`, {
    method: "GET",
    headers: { accept: "application/json" },
    maxResponseBytes: 4 * 1024 * 1024,
  });
  const body = res.json() as { result?: string; data?: unknown[] } | null;
  if (!body || body.result !== "success" || !Array.isArray(body.data)) return [];
  const num = (value: unknown) =>
    Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
  return body.data.flatMap((raw): XemEntry[] => {
    const entry = raw as { tvdb?: Record<string, unknown>; scene?: Record<string, unknown> };
    if (!entry?.tvdb || !entry.scene) return [];
    const tvdb = {
      season: num(entry.tvdb.season),
      episode: num(entry.tvdb.episode),
      absolute: num(entry.tvdb.absolute),
    };
    const scene = {
      season: num(entry.scene.season),
      episode: num(entry.scene.episode),
      absolute: num(entry.scene.absolute),
    };
    if (tvdb.season === undefined || tvdb.episode === undefined) return [];
    return [{ tvdb, scene }];
  });
}

/** Store the mappings that differ from TVDB numbering for one series; returns the stored count. */
export async function storeSceneMappings(
  db: Db,
  seriesId: string,
  entries: XemEntry[]
): Promise<number> {
  const episodes = await db
    .selectFrom("episodes")
    .select(["identity_id", "season_number", "episode_number", "absolute_number"])
    .where("series_identity_id", "=", seriesId)
    .execute();
  const byNumber = new Map(
    episodes.map((episode) => [`${episode.season_number}x${episode.episode_number}`, episode])
  );
  const now = nowIso();
  let stored = 0;
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom("scene_mappings").where("series_identity_id", "=", seriesId).execute();
    for (const entry of entries) {
      const episode = byNumber.get(`${entry.tvdb.season}x${entry.tvdb.episode}`);
      if (!episode) continue;
      const differs =
        entry.scene.season !== entry.tvdb.season ||
        entry.scene.episode !== entry.tvdb.episode ||
        (entry.scene.absolute !== undefined &&
          entry.scene.absolute !== (episode.absolute_number ?? entry.tvdb.absolute));
      if (!differs) continue;
      await trx
        .insertInto("scene_mappings")
        .values({
          episode_identity_id: episode.identity_id,
          series_identity_id: seriesId,
          scene_season: entry.scene.season ?? null,
          scene_episode: entry.scene.episode ?? null,
          scene_absolute: entry.scene.absolute ?? null,
          source: "xem",
          fetched_at: now,
        })
        .onConflict((conflict) => conflict.column("episode_identity_id").doNothing())
        .execute();
      stored++;
    }
  });
  return stored;
}

/** Daily sweep over anime series, and series with scene numbering on (Sonarr), that have a TVDB id. */
export async function refreshSceneMappings(deps: { db: Db; http: HttpRequester; now?: Date }) {
  const now = deps.now ?? new Date();
  const stale = new Date(now.getTime() - REFRESH_HOURS * 3_600_000).toISOString();
  const series = await deps.db
    .selectFrom("series as s")
    .innerJoin("external_aliases as a", (join) =>
      join.onRef("a.identity_id", "=", "s.identity_id").on("a.provider", "=", "tvdb").on("a.namespace", "=", "series")
    )
    .select(["s.identity_id as id", "s.monitor_policy as policy", "a.value as tvdbId"])
    .execute();
  const anime = series.filter((row) => {
    try {
      const policy = JSON.parse(row.policy ?? "{}") as { seriesType?: string; sceneNumbering?: unknown };
      return policy.seriesType === "anime" || policy.sceneNumbering === true;
    } catch {
      return false;
    }
  });
  let refreshed = 0;
  let mapped = 0;
  for (const row of anime) {
    if (refreshed >= BATCH) break;
    // the fetch time is kept per series even when nothing differs (most series store no rows)
    const ledgerKey = `scene-mappings.fetched:${row.id}`;
    const last = await deps.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", ledgerKey)
      .executeTakeFirst();
    if (last && last.value > stale) continue;
    const entries = await fetchXemMappings(deps.http, row.tvdbId).catch(() => null);
    if (!entries) continue;
    mapped += await storeSceneMappings(deps.db, row.id, entries);
    const at = nowIso();
    await deps.db
      .insertInto("app_settings")
      .values({ key: ledgerKey, value: at, updated_at: at })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value: at, updated_at: at }))
      .execute();
    refreshed++;
  }
  return { anime: anime.length, refreshed, mapped };
}
