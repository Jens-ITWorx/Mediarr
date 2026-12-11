import { nowIso, type Db } from "@mediarr/database";
import {
  EpisodeOrderNeedsReviewError,
  withRepresentationWrite,
} from "@mediarr/domain";
import type { TmdbSeriesStructure } from "@mediarr/metadata";

function review(reason: string): never {
  throw new EpisodeOrderNeedsReviewError([reason]);
}

async function readWeakCrossReferences(db: Db, seriesId: string, tmdbId: string) {
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["id", "provider", "value", "confidence", "verified_at"])
    .where("identity_id", "=", seriesId)
    .where("namespace", "=", "series")
    .where("provider", "in", ["tmdb", "tvdb"])
    .orderBy("provider")
    .limit(3)
    .execute();
  const tmdb = aliases.find((alias) => alias.provider === "tmdb");
  if (!tmdb || tmdb.value !== tmdbId) return review("series-provider-identity-changed");
  if (tmdb.confidence >= 0.9) return null;
  const tvdb = aliases.find((alias) => alias.provider === "tvdb");
  if (
    aliases.length !== 2 ||
    !tmdb.verified_at ||
    !tvdb?.verified_at ||
    tvdb.confidence < 0.9 ||
    ![tmdb.value, tvdb.value].every((id) => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)))
  ) {
    return review("series-provider-identity-unverified");
  }
  const competing = await db
    .selectFrom("external_aliases")
    .select("id")
    .where("identity_id", "!=", seriesId)
    .where("namespace", "=", "series")
    .where((eb) =>
      eb.or([
        eb.and([eb("provider", "=", "tmdb"), eb("value", "=", tmdb.value)]),
        eb.and([eb("provider", "=", "tvdb"), eb("value", "=", tvdb.value)]),
      ])
    )
    .executeTakeFirst();
  if (competing) return review("ambiguous-series-provider-identity");
  return { tmdb, tvdb };
}

interface SeriesSyncSource {
  readTmdb(id: string): Promise<TmdbSeriesStructure>;
  readByTvdb(id: string): Promise<TmdbSeriesStructure>;
  authorize(db: Db): Promise<void>;
}

/** A weak title match must agree with the independently verified TVDB link before episode sync. */
export async function loadSeriesSyncStructure(
  db: Db,
  seriesId: string,
  tmdbId: string,
  source: SeriesSyncSource
): Promise<TmdbSeriesStructure> {
  const references = await readWeakCrossReferences(db, seriesId, tmdbId);
  if (!references) return source.readTmdb(tmdbId);
  const structure = await source.readByTvdb(references.tvdb.value);
  if (structure.tmdbId !== tmdbId) return review("series-provider-identity-changed");

  await withRepresentationWrite(db, async (trx) => {
    await source.authorize(trx);
    const current = await readWeakCrossReferences(trx, seriesId, tmdbId);
    if (!current || JSON.stringify(current) !== JSON.stringify(references))
      return review("series-provider-identity-changed");
    const updated = await trx
      .updateTable("external_aliases")
      .set({ confidence: 0.95, verified_at: nowIso() })
      .where("id", "=", current.tmdb.id)
      .where("value", "=", current.tmdb.value)
      .where("confidence", "=", current.tmdb.confidence)
      .where("verified_at", "=", current.tmdb.verified_at)
      .where((eb) =>
        eb.exists(
          eb.selectFrom("external_aliases as verified_tvdb")
            .select("verified_tvdb.id")
            .where("verified_tvdb.id", "=", current.tvdb.id)
            .where("verified_tvdb.value", "=", current.tvdb.value)
            .where("verified_tvdb.confidence", "=", current.tvdb.confidence)
            .where("verified_tvdb.verified_at", "=", current.tvdb.verified_at)
        )
      )
      .executeTakeFirst();
    if (updated.numUpdatedRows !== 1n) return review("series-provider-identity-changed");
  });
  return structure;
}
