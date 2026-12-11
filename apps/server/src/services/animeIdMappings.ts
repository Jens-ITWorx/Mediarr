import { nowIso, sql, type Db } from "@mediarr/database";
import { IdentityRepository } from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";

/**
 * Anime identity mapping (master TODO 350). A community id list (by default Fribb/anime-lists,
 * derived from anime-offline-database and Anime-Lists) links AniDB ↔ AniList ↔ MyAnimeList ↔
 * TVDB (+season) ↔ TMDB. Mediarr syncs it into `anime_id_mappings` and attaches the matching
 * AniList/AniDB/MAL ids to anime series it knows by TVDB/TMDB, so anime providers resolve the same
 * show. The source is OFF until the owner enables it (setting `anime.idMappings.source`): the list
 * carries its own data licence and attribution terms (an owner decision, DECISION_LOG).
 */
export const DEFAULT_ANIME_MAPPING_SOURCE =
  "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-full.json";
const SETTING = "anime.idMappings.source";
const MAX_BYTES = 64 * 1024 * 1024;

interface FribbEntry {
  anidb_id?: number;
  anilist_id?: number;
  mal_id?: number;
  thetvdb_id?: number;
  tvdb_id?: number;
  themoviedb_id?: number | string;
  type?: string;
  season?: { tvdb?: number };
}

export async function animeMappingSource(db: Db): Promise<string | null> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", SETTING)
    .executeTakeFirst();
  const value = row?.value?.trim();
  if (!value) return null;
  return /^https:\/\/[^\s]+$/.test(value) ? value : null;
}

const int = (value: unknown) => {
  const n = typeof value === "string" ? Number(value) : value;
  return Number.isSafeInteger(n) && (n as number) > 0 ? (n as number) : null;
};

/** Parse the list into rows (entries without an AniDB id are skipped). */
export function parseAnimeList(body: unknown): {
  anidb_id: number;
  anilist_id: number | null;
  mal_id: number | null;
  tvdb_id: number | null;
  tvdb_season: number | null;
  tmdb_id: number | null;
  kind: string | null;
}[] {
  if (!Array.isArray(body)) throw new Error("anime id list is not an array");
  const rows = new Map<number, ReturnType<typeof parseAnimeList>[number]>();
  for (const raw of body as FribbEntry[]) {
    const anidb = int(raw?.anidb_id);
    if (!anidb) continue;
    rows.set(anidb, {
      anidb_id: anidb,
      anilist_id: int(raw.anilist_id),
      mal_id: int(raw.mal_id),
      tvdb_id: int(raw.thetvdb_id ?? raw.tvdb_id),
      tvdb_season: Number.isSafeInteger(raw.season?.tvdb) ? raw.season!.tvdb! : null,
      tmdb_id: int(raw.themoviedb_id),
      kind: typeof raw.type === "string" ? raw.type.slice(0, 16) : null,
    });
  }
  return [...rows.values()];
}

export async function syncAnimeIdMappings(deps: { db: Db; http: HttpRequester }) {
  const source = await animeMappingSource(deps.db);
  if (!source) return { enabled: false, rows: 0 };
  const res = await deps.http.request(source, {
    method: "GET",
    headers: { accept: "application/json" },
    maxResponseBytes: MAX_BYTES,
    timeoutMs: 120_000,
  });
  const rows = parseAnimeList(res.json());
  if (rows.length < 100)
    throw new Error("anime id list is suspiciously small; keeping the previous mapping");
  const now = nowIso();
  await deps.db.transaction().execute(async (trx) => {
    await trx.deleteFrom("anime_id_mappings").execute();
    for (let index = 0; index < rows.length; index += 500)
      await trx
        .insertInto("anime_id_mappings")
        .values(rows.slice(index, index + 500).map((row) => ({ ...row, synced_at: now })))
        .execute();
  });
  return { enabled: true, rows: rows.length, linked: await linkAnimeSeries(deps.db) };
}

const LIST_CONFIDENCE = 0.8;

/** Attach AniList/AniDB/MAL aliases to anime series known by TVDB or TMDB id. */
export async function linkAnimeSeries(db: Db): Promise<number> {
  const series = await db
    .selectFrom("series as s")
    .innerJoin("external_aliases as a", "a.identity_id", "s.identity_id")
    .select(["s.identity_id as id", "s.monitor_policy as policy", "a.provider", "a.value"])
    .where("a.provider", "in", ["tvdb", "tmdb"])
    .where("a.namespace", "=", "series")
    .execute();
  const identities = new IdentityRepository(db);
  let linked = 0;
  for (const row of series) {
    let anime = false;
    try {
      anime = (JSON.parse(row.policy ?? "{}") as { seriesType?: string }).seriesType === "anime";
    } catch {
      anime = false;
    }
    const id = int(row.value);
    if (!anime || !id) continue;
    // a multi-season TVDB show maps to one AniDB entry per season; season 1 (or unset) is the show
    let query = db
      .selectFrom("anime_id_mappings")
      .selectAll()
      .where(row.provider === "tvdb" ? "tvdb_id" : "tmdb_id", "=", id);
    // TMDB movie and TV ids are separate number spaces: a series never takes a movie's ids
    if (row.provider === "tmdb")
      query = query.where((eb) => eb.or([eb("kind", "is", null), eb("kind", "!=", "MOVIE")]));
    const match = await query
      .orderBy(sql`coalesce(tvdb_season, 1)`)
      .orderBy("anidb_id")
      .executeTakeFirst();
    if (!match) continue;
    // a list-derived id (confidence 0.8) never replaces a stronger, e.g. verified, alias
    const link = async (provider: string, namespace: string, value: number | null) => {
      if (!value) return;
      const existing = await db
        .selectFrom("external_aliases")
        .select("confidence")
        .where("identity_id", "=", row.id)
        .where("provider", "=", provider)
        .where("namespace", "=", namespace)
        .executeTakeFirst();
      if (existing && Number(existing.confidence) > LIST_CONFIDENCE) return;
      await identities.setExternalAlias(row.id, {
        provider,
        namespace,
        value: String(value),
        confidence: LIST_CONFIDENCE,
      });
    };
    await link("anidb", "anime", match.anidb_id);
    await link("anilist", "anime", match.anilist_id);
    await link("anilist", "mal-anime", match.mal_id);
    linked++;
  }
  return linked;
}
